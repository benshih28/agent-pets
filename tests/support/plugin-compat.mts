import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'
import { strToU8, zipSync } from 'fflate'
import type { PluginBrokerOptions } from '../../electron/plugin-broker.ts'
import { invalid } from './invalid.mts'
import { removeTempTree } from './temp-dir.mts'

type Modules = {
  hostAssets: typeof import('../../electron/plugin-host-assets.ts')
  panelBridge: typeof import('../../electron/plugin-panel-view-bridge.ts')
  manifest: typeof import('../../electron/plugin-manifest.ts')
  registry: typeof import('../../electron/plugin-registry.ts')
  preferences: typeof import('../../electron/plugin-preferences.ts')
  settings: typeof import('../../electron/plugin-settings.ts')
  secrets: typeof import('../../electron/plugin-secrets.ts')
  broker: typeof import('../../electron/plugin-broker.ts')
}

const FILES: { [K in keyof Modules]: string } = {
  hostAssets: 'plugin-host-assets.ts',
  panelBridge: 'plugin-panel-view-bridge.ts',
  manifest: 'plugin-manifest.ts',
  registry: 'plugin-registry.ts',
  preferences: 'plugin-preferences.ts',
  settings: 'plugin-settings.ts',
  secrets: 'plugin-secrets.ts',
  broker: 'plugin-broker.ts',
}

/** 任一版本的原始碼樹都能載入，黃金檔才能由已發行的版本產生。 */
export async function loadPluginModules(root: string): Promise<Modules> {
  const entries = Object.entries(FILES).map(async ([name, file]) => [name, await import(pathToFileURL(path.join(root, 'electron', file)).href)])
  return Object.fromEntries(await Promise.all(entries)) as Modules
}

const TOKEN = '123e4567-e89b-42d3-a456-426614174000'
const plain = (value: unknown): unknown => value === undefined ? null : JSON.parse(JSON.stringify(value))

type ApiNode = { [key: string]: ApiNode } | ((...args: unknown[]) => unknown)

/** 走訪 API 物件，每個函式以 0–2 個參數各呼叫一次，記下它送出的請求。 */
async function recordCalls(api: ApiNode, sent: unknown[]): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {}
  async function visit(node: ApiNode, name: string): Promise<void> {
    if (typeof node !== 'function') {
      for (const [key, child] of Object.entries(node)) await visit(child, name ? `${name}.${key}` : key)
      return
    }
    const outcomes: unknown[] = []
    for (const args of [[], ['one'], ['one', 'two'], [() => {}], [60, () => {}]]) {
      sent.length = 0
      let returned: string
      try {
        const value = node(...args)
        returned = value === null ? 'null' : typeof value === 'object' && 'then' in (value as object) ? 'promise' : typeof value
        if (returned === 'promise') (value as Promise<unknown>).then(() => {}, () => {})
        // 訂閱類一律回傳取消函式；立刻取消，不留計時器。
        if (typeof value === 'function') (value as () => void)()
      } catch (error) {
        returned = `throws ${(error as { code?: string }).code}`
      }
      await Promise.resolve()
      outcomes.push({ returned, sent: plain(sent) })
    }
    result[name] = outcomes
  }
  await visit(api, '')
  return result
}

async function recordWorkerApi(modules: Modules): Promise<unknown> {
  const sent: unknown[] = []
  const messages: Array<{ type?: string; request?: { method: string; args: unknown[] } }> = []
  let api: ApiNode | null = null
  const events: unknown[] = []
  const scope: Record<string, unknown> = {
    origin: 'null',
    postMessage: (value: (typeof messages)[number]) => {
      messages.push(value)
      if (value.request) sent.push([value.request.method, value.request.args])
    },
    addEventListener: () => {},
    close: () => { events.push('closed') },
  }
  const source = decodeURIComponent(modules.hostAssets.PLUGIN_HOST_WORKER_URL.replace(/^[^,]*,/, ''))
  const importCall = "await import('agent-pets://plugin/' + pluginToken + '/' + entry)"
  if (!source.includes(importCall)) throw new Error('worker bootstrap no longer imports the plugin entry the same way')
  vm.runInNewContext(source.replace(importCall, 'loadPlugin(entry)'), {
    self: scope, setInterval, clearInterval,
    loadPlugin: () => ({ default: {
      activate: (value: ApiNode) => { api = value },
      deactivate: () => { events.push('deactivated') },
    } }),
  })
  const deliver = (data: unknown): Promise<void> => (scope.onmessage as (event: unknown) => Promise<void>)({ data })
  await deliver({
    type: 'activate', pluginId: 'sample-plugin', token: TOKEN, entry: 'dist/main.js',
    scheduleEnabled: true, scheduleMinIntervalSec: 60, agentStatusEnabled: true,
  })
  if (!api) throw new Error('the worker did not activate the plugin')
  const activated = plain(messages)
  const calls = await recordCalls(api, sent)

  const loose = api as unknown as Record<string, Record<string, (listener: (value: unknown) => void) => void>>
  for (const [group, member] of [['settings', 'onChange'], ['pet', 'onStatusChange'], ['commands', 'onInvoke'], ['theme', 'onDidChange'], ['ui', 'onMessage']] as const) {
    loose[group]![member]!(value => events.push([`${group}.${member}`, plain(value)]))
  }
  await deliver({ type: 'settings-changed', value: { color: 'red' } })
  await deliver({ type: 'status-changed', value: [{ state: 'idle' }, { state: 'thinking' }] })
  await deliver({ type: 'command-invoke', commandId: 'refresh' })
  await deliver({ type: 'theme-changed', value: { apiVersion: 1, mode: 'dark', tokens: { a: 'b' } } })
  await deliver({ type: 'ui-message', value: [1, 2] })
  await deliver({ type: 'deactivate' })
  return { activated, calls, events }
}

async function recordPanelApi(modules: Modules): Promise<unknown> {
  const sent: unknown[] = []
  const api = modules.panelBridge.createPluginPanelPublicApi({
    invoke: async (method, args) => { sent.push([method, args]); return { ok: true, value: null } },
    onMessage: () => () => {},
    onThemeChange: () => () => {},
    consumeUserActivation: () => true,
  })
  return recordCalls(api as unknown as ApiNode, sent)
}

function readPluginDirectory(directory: string): Record<string, Uint8Array> {
  const files: Record<string, Uint8Array> = {}
  for (const entry of fs.readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name)
    files[path.relative(directory, file).split(path.sep).join('/')] = new Uint8Array(fs.readFileSync(file))
  }
  return files
}

/** 用到每一種權限與貢獻的插件；localPorts 與網路互斥，所以另外一份。 */
const RICH_MANIFESTS: Record<string, unknown> = {
  'compat-rich': {
    id: 'compat-rich', name: { 'zh-TW': '完整插件', 'en-US': 'Rich plugin' }, version: '1.2.3', apiVersion: '1', author: 'Compat',
    entry: 'dist/main.js',
    permissions: {
      network: { hosts: ['api.example.com', '*.example.org'], userGranted: true }, links: { hosts: ['example.com'] },
      secrets: ['apiToken'], schedule: { minIntervalSec: 30 }, storage: true, agentStatus: true,
    },
    contributes: {
      feed: true, reaction: true, badge: true,
      settings: { type: 'object', properties: {
        endpoint: { type: 'string', title: { 'zh-TW': '網址', 'en-US': 'URL' }, default: 'https://api.example.com' },
        interval: { type: 'number', title: { 'zh-TW': '間隔', 'en-US': 'Interval' }, minimum: 1, maximum: 60, default: 5 },
        verbose: { type: 'boolean', title: { 'zh-TW': '詳細', 'en-US': 'Verbose' }, default: false },
        level: { type: 'string', title: { 'zh-TW': '等級', 'en-US': 'Level' }, enum: ['low', 'high'], default: 'low' },
        'apiToken': { type: 'string', format: 'secret', title: { 'zh-TW': '權杖', 'en-US': 'Token' } },
      } },
      panelView: { entry: 'ui/index.html', title: { 'zh-TW': '畫面', 'en-US': 'View' }, preferredSize: { width: 5000, height: 10 } },
      commands: [{ id: 'refresh', title: { 'zh-TW': '重新整理', 'en-US': 'Refresh' } }],
      tray: { commands: ['refresh'] },
      eventSource: { family: 'compat', displayName: { 'zh-TW': '來源', 'en-US': 'Source' } },
    },
  },
  'compat-ports': {
    id: 'compat-ports', name: { 'zh-TW': '埠插件', 'en-US': 'Ports plugin' }, version: '0.1.0', apiVersion: '1', author: 'Compat',
    entry: 'main.js', permissions: { localPorts: { list: true, openInBrowser: true, terminate: true }, storage: true },
    contributes: { panelView: { entry: 'ui/index.html', title: { 'zh-TW': '埠', 'en-US': 'Ports' } } },
  },
}

const INSTALLED_AT = 1_700_000_000_000
const INSTALLED = ['ok-notify', 'ok-skin', 'ok-panel-theme', 'ok-signed', 'compat-rich', 'compat-ports']
const encryption = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value, 'utf8').reverse(),
  decryptString: (value: Buffer) => Buffer.from(value).reverse().toString('utf8'),
}

function pluginFiles(fixtureRoot: string, pluginId: string): Record<string, Uint8Array> {
  const rich = RICH_MANIFESTS[pluginId]
  if (!rich) return readPluginDirectory(path.join(fixtureRoot, pluginId))
  return Object.fromEntries([
    ['plugin.json', JSON.stringify(rich)],
    ['dist/main.js', 'export default { activate() {} }'], ['main.js', 'export default { activate() {} }'],
    ['ui/index.html', '<!doctype html>'],
  ].map(([name, text]) => [name, strToU8(text!)]))
}

function storageBroker(modules: Modules, userData: string, manifest: ReturnType<typeof parsed>) {
  return new modules.broker.PluginBroker({
    userDataDirectory: userData,
    getContext: () => ({ manifest, enabled: true, pluginsEnabled: true, dndEnabled: false, storageBytesPerPlugin: 1024 * 1024 }),
    feed: invalid<PluginBrokerOptions['feed']>({}),
    onReaction: () => ({ ok: true }),
    now: () => INSTALLED_AT,
  })
}

function parsed(modules: Modules, value: unknown) {
  const result = modules.manifest.parsePluginManifest(value)
  if (!result.ok) throw new Error(result.error)
  return result.manifest
}

/** 以這個版本安裝插件並寫入各種資料，回傳磁碟上的 JSON 檔。 */
export function writePluginData(modules: Modules, fixtureRoot: string): Record<string, unknown> {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-compat-write-'))
  try {
    let sequence = 0
    const registry = new modules.registry.PluginRegistry(userData, { now: () => INSTALLED_AT, createToken: () => `token-${++sequence}` })
    for (const pluginId of INSTALLED) {
      const plan = registry.planInstall(zipSync(pluginFiles(fixtureRoot, pluginId)))
      if (!plan.ok) throw new Error(`${pluginId}: ${plan.error}`)
      const installed = registry.install(plan.value.token, true, true)
      if (!installed.ok) throw new Error(`${pluginId}: ${installed.error}`)
    }
    registry.setStatus('compat-rich', 'enabled')
    registry.setStatus('ok-notify', 'disabled_crashed')

    const preferences = new modules.preferences.PluginPreferencesStore(userData)
    preferences.updateGlobal({ pluginsEnabled: true, developerMode: true, onlineCatalogEnabled: true, dailyUpdateCheck: true, resources: { maxEnabledPlugins: 7 } })
    preferences.updatePlugin('compat-rich', { enabled: true, muted: true, rateLimitPer10Min: 12, targetPetId: 'default', grantedHosts: ['extra.example.net'] })
    preferences.updatePlugin('ok-notify', { enabled: false })
    preferences.setLastCatalogAutoCheckDay('2026-01-02')

    const rich = parsed(modules, RICH_MANIFESTS['compat-rich'])
    new modules.settings.PluginSettingsStore(userData).set('compat-rich', rich, { interval: 9, level: 'high' })
    new modules.secrets.PluginSecretsStore(userData, encryption).set('compat-rich', 'apiToken', 's3cret', ['apiToken'])
    for (const pluginId of ['compat-rich', 'compat-ports']) {
      const broker = storageBroker(modules, userData, parsed(modules, RICH_MANIFESTS[pluginId]))
      broker.handle(pluginId, { id: '1', method: 'storage.set', args: ['state', { count: 3, tags: ['a', '中文'] }] })
      broker.removePlugin(pluginId, true)
    }

    return Object.fromEntries(fs.readdirSync(userData, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json') && entry.name !== 'plugin.json' && entry.name !== 'signature.json' && !entry.name.startsWith('.'))
      .map(entry => path.join(entry.parentPath, entry.name))
      .map(file => [path.relative(userData, file).split(path.sep).join('/'), JSON.parse(fs.readFileSync(file, 'utf8')) as unknown])
      .sort(([a], [b]) => String(a).localeCompare(String(b))))
  } finally {
    removeTempTree(userData)
  }
}

/** 讀取某個版本留下的資料檔，回傳插件與設定頁實際會看到的內容。 */
export function readPluginData(modules: Modules, files: Record<string, unknown>): unknown {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-compat-read-'))
  try {
    for (const [name, value] of Object.entries(files)) {
      const file = path.join(userData, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(value))
    }
    const rich = parsed(modules, RICH_MANIFESTS['compat-rich'])
    const preferences = new modules.preferences.PluginPreferencesStore(userData)
    return plain({
      registry: new modules.registry.PluginRegistry(userData).list(),
      preferences: preferences.get(),
      lastCatalogAutoCheckDay: preferences.getLastCatalogAutoCheckDay(),
      settings: new modules.settings.PluginSettingsStore(userData).get('compat-rich', rich),
      secret: new modules.secrets.PluginSecretsStore(userData, encryption).get('compat-rich', 'apiToken', ['apiToken']),
      storage: ['compat-rich', 'compat-ports'].map(pluginId => storageBroker(modules, userData, parsed(modules, RICH_MANIFESTS[pluginId]))
        .handle(pluginId, { id: '1', method: 'storage.get', args: ['state'] })),
    })
  } finally {
    removeTempTree(userData)
  }
}

export async function recordPluginContract(modules: Modules, fixtureRoot: string): Promise<{ workerApi: unknown; panelApi: unknown; manifests: Record<string, unknown> }> {
  const manifests: Record<string, unknown> = {}
  for (const pluginId of fs.readdirSync(fixtureRoot).sort()) {
    const file = path.join(fixtureRoot, pluginId, 'plugin.json')
    if (fs.existsSync(file)) manifests[pluginId] = plain(modules.manifest.parsePluginManifest(JSON.parse(fs.readFileSync(file, 'utf8'))))
  }
  for (const [pluginId, value] of Object.entries(RICH_MANIFESTS)) manifests[pluginId] = plain(modules.manifest.parsePluginManifest(value))
  return { workerApi: await recordWorkerApi(modules), panelApi: await recordPanelApi(modules), manifests }
}
