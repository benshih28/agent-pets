import assert from 'node:assert/strict'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { BrowserWindow, MessageBoxOptions } from 'electron'
import type { PortInventoryEntry } from '#shared/types/local-ports.ts'
import type { PluginInstancePreferences, PluginManifest } from '#shared/types/plugin.ts'
import { createPluginContexts } from '../electron/main/plugin-contexts.ts'
import { createPluginSuite, type PluginSuite, type PluginSuiteDeps } from '../electron/main/plugin-suite.ts'
import type { PluginHostWindowController } from '../electron/plugin-host-window.ts'
import type { PluginRegistryEntry } from '../electron/plugin-registry.ts'
import { fakeBrowserWindow } from './support/fake-electron.mts'
import { pluginPreference, pluginPreferences, registryEntry, writePlugin } from './support/plugin-fixtures.mts'
import { tempDirectory } from './support/temp-dir.mts'
import { fakeWindowPair } from './support/window-pair.mts'

const ID = 'demo-one'
const ALLOW_HOST = 0
const CONFIRM_TERMINATE = 1
const PORT: PortInventoryEntry = {
  port: 5173, bind: 'loopback', processName: 'node', pid: 4242, ownedByCurrentUser: true, via: null, startedAt: 1_000, knownService: null, ipv4: true,
}

async function setup(t: TestContext, permissions: PluginManifest['permissions']) {
  const root = tempDirectory(t, 'plugin-suite-')
  const versions = join(root, 'plugins')
  writePlugin(versions, ID, { permissions })
  const state = {
    entries: [registryEntry(ID)] as PluginRegistryEntry[],
    plugins: { [ID]: pluginPreference() } as Record<string, PluginInstancePreferences>,
    answer: -1,
    duringDialog: async () => {},
  }
  const dialogs: Array<{ parent: BrowserWindow | null; options: MessageBoxOptions }> = []
  const calls: string[] = []
  const windows = { panel: fakeBrowserWindow({ isDestroyed: () => false }) as BrowserWindow | null, pet: fakeBrowserWindow({ isDestroyed: () => false }) as BrowserWindow | null }
  let suite: PluginSuite | null = null
  let hostOptions: ConstructorParameters<typeof PluginHostWindowController>[0] | null = null
  let filterHeaders: ((details: { requestHeaders: Record<string, string> }, callback: (result: { requestHeaders: Record<string, string> }) => void) => void) | null = null
  let alive = true
  const contexts = createPluginContexts({
    stores: () => ({
      registry: { read: () => state.entries },
      preferences: { get: () => pluginPreferences({ ...state.plugins }), getPlugin: () => pluginPreference() },
    }),
    codeRoot: ({ id, currentVersion }) => join(versions, id, currentVersion),
    dndEnabled: () => false,
    isDevelopment: () => false,
    reportLimit: () => {},
  })
  const networkSession = {
    setPermissionCheckHandler: () => {}, setPermissionRequestHandler: () => {}, setDevicePermissionHandler: () => {},
    webRequest: { onBeforeSendHeaders: (handler: typeof filterHeaders) => { filterHeaders = handler }, onHeadersReceived: () => {} },
  }
  // 只給建立整組與授權流程會碰到的成員；畫面與宿主視窗各自有測試。
  suite = createPluginSuite({
    userDataDirectory: root,
    uiPreloadPath: '/preload.js',
    tokensCss: '',
    electron: {
      session: { fromPartition: () => networkSession },
      safeStorage: { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret', encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString() },
      nativeTheme: { shouldUseDarkColors: false },
      shell: { openExternal: async (url: string) => { calls.push(`open:${url}`) } },
      app: { getAppMetrics: () => [] },
    },
    windows: fakeWindowPair(windows),
    contexts,
    live: () => suite,
    showDialog: async (parent: BrowserWindow | null, options: MessageBoxOptions) => {
      dialogs.push({ parent, options })
      await state.duringDialog()
      return { response: state.answer, checkboxChecked: false }
    },
    createHostWindow: (options: NonNullable<typeof hostOptions>) => { hostOptions = options; return {
      notifyDataChanged: (id: string, topic: string) => { calls.push(`data:${id}:${topic}`) },
      notifyLocaleChanged: (locale: string) => { calls.push(`locale:${locale}`) },
    } },
    requestNetwork: async () => new Response('ok'),
    lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    ports: {
      inventory: { list: async () => ({ entries: alive ? [PORT] : [], truncated: false, capturedAt: 0, platformSupport: 'stable' as const }) },
      processControl: {
        target: (pid: number) => ({ signal: async () => { calls.push(`signal:${pid}`); alive = false; return 'sent' as const }, close: () => {} }),
        isAlive: () => alive,
      },
    },
    translate: (key: string) => key,
    locale: { value: 'en-US' },
    log: () => {},
    ownPorts: () => [],
    dndEnabled: () => false,
    isFeedVisible: () => true,
    rendererOrigin: () => null,
    submitReaction: () => null,
    sync: async () => { calls.push('sync'); await contexts.refresh() },
    disableCrashed: (id: string) => { calls.push(`disableCrashed:${id}`); return true },
    send: new Proxy({}, { get: () => () => {} }),
  } as unknown as PluginSuiteDeps)
  await contexts.refresh()
  const built = suite
  let id = 0
  const rpc = async (method: string, ...args: unknown[]) => await built.broker.handle(ID, { id: `rpc-${id += 1}`, method, args }) as { ok: boolean; value?: unknown; error?: string }
  const terminate = async () => {
    const listed = await rpc('ports.list')
    const entries = (listed.value as { entries?: Array<{ id: string }> } | undefined)?.entries
    return built.localPorts.terminate(ID, entries?.[0]?.id, true)
  }
  const sentHeaders = (requestHeaders: Record<string, string>) => {
    let result: Record<string, string> = {}
    filterHeaders!({ requestHeaders }, value => { result = value.requestHeaders })
    return result
  }
  return { suite: built, state, dialogs, calls, windows, contexts, rpc, terminate, sentHeaders, crash: (count: number) => hostOptions!.onPluginCrash!(ID, count, 'worker') }
}

test('a process is only ended when the manifest declares it and the user confirms', async t => {
  const refused = await setup(t, { localPorts: { list: true } })
  refused.state.answer = CONFIRM_TERMINATE
  assert.deepEqual(await refused.terminate(), { ok: false, error: 'not_permitted' })
  assert.equal(refused.dialogs.length, 0)

  const h = await setup(t, { localPorts: { list: true, terminate: true } })
  for (const answer of [0, -1]) {
    h.state.answer = answer
    assert.deepEqual(await h.terminate(), { ok: true, value: { result: 'cancelled' } })
  }
  assert.ok(!h.calls.includes('signal:4242'))
  h.state.answer = CONFIRM_TERMINATE
  assert.deepEqual(await h.terminate(), { ok: true, value: { result: 'terminated' } })
  assert.ok(h.calls.includes('signal:4242'))
  assert.ok(h.dialogs.every(({ options }) => options.defaultId === 0 && options.cancelId === 0))
})

test('a host is granted only when the manifest allows asking and the user agrees', async t => {
  const refused = await setup(t, { network: { hosts: ['api.example.com'] } })
  refused.state.answer = ALLOW_HOST
  assert.equal((await refused.rpc('net.requestHost', 'other.example.com', 'why')).error, 'not_permitted')
  assert.equal(refused.dialogs.length, 0)

  for (const [answer, granted] of [[1, []], [-1, []], [ALLOW_HOST, ['other.example.com']]] as const) {
    const h = await setup(t, { network: { hosts: ['api.example.com'], userGranted: true } })
    h.state.answer = answer
    assert.equal((await h.rpc('net.requestHost', 'other.example.com', 'why')).ok, granted.length > 0)
    assert.deepEqual(h.suite.preferences.getPlugin(ID).grantedHosts, granted)
  }
})

test('asking for a new site says which readable data could reach it', async t => {
  for (const [permissions, detail] of [[{}, undefined], [{ usage: true, turns: true }, 'pluginNetworkRequestData'], [{ storage: true }, 'pluginNetworkRequestData']] as const) {
    const h = await setup(t, { ...permissions, network: { hosts: ['api.example.com'], userGranted: true } })
    await h.rpc('net.requestHost', 'other.example.com', 'why')
    assert.equal(h.dialogs[0].options.detail, detail)
  }
})

test('data changes are announced only to a running plugin that declares the topic', async t => {
  const h = await setup(t, { usage: true })
  h.suite.announceData('quota')
  h.suite.announceData('usage')
  h.suite.announceLocale('zh-TW')
  assert.deepEqual(h.calls, ['data:demo-one:usage', 'locale:zh-TW'])
  h.state.plugins[ID] = pluginPreference({ enabled: false })
  await h.contexts.refresh()
  h.suite.announceData('usage')
  assert.equal(h.calls.length, 2)
})

test('consent given after the plugin was removed, updated or reinstalled is dropped', async t => {
  const changes: Array<PluginRegistryEntry[]> = [[], [registryEntry(ID, { currentVersion: '2.0.0' })], [registryEntry(ID, { installedAt: 2 })]]
  for (const entries of changes) {
    const h = await setup(t, { network: { hosts: ['api.example.com'], userGranted: true } })
    h.state.answer = ALLOW_HOST
    h.state.duringDialog = async () => { h.state.entries = entries }
    assert.equal((await h.rpc('net.requestHost', 'other.example.com', 'why')).error, 'disabled')
    assert.deepEqual(h.suite.preferences.getPlugin(ID).grantedHosts, [])
  }
})

test('consent dialogs belong to the panel, or to the pet when there is no panel', async t => {
  const h = await setup(t, { network: { hosts: ['api.example.com'], userGranted: true } })
  await h.rpc('net.requestHost', 'one.example.com', 'why')
  assert.equal(h.dialogs[0].parent, h.windows.panel)
  h.windows.panel = null
  await h.rpc('net.requestHost', 'two.example.com', 'why')
  assert.equal(h.dialogs[1].parent, h.windows.pet)
})

test('external links open only hosts declared for links, not hosts granted for the network', async t => {
  const h = await setup(t, { network: { hosts: ['api.example.com'] }, links: { hosts: ['docs.example.com'] } })
  assert.deepEqual(await h.suite.externalLinks.open(ID, 'https://api.example.com/', true), { ok: false, error: 'host_not_allowed' })
  assert.equal((await h.suite.externalLinks.open(ID, 'https://docs.example.com/', true)).ok, true)
  assert.deepEqual(h.calls.filter(call => call.startsWith('open')), ['open:https://docs.example.com/'])
})

test('a plugin reads only the secrets it declares', async t => {
  const h = await setup(t, { secrets: ['token'] })
  h.suite.secrets.set(ID, 'token', 'mine', ['token'])
  h.suite.secrets.set(ID, 'old-key', 'stale', ['old-key'])
  assert.deepEqual(await h.rpc('secrets.get', 'token').then(result => [result.ok, result.value]), [true, 'mine'])
  assert.equal((await h.rpc('secrets.get', 'old-key')).error, 'not_permitted')
})

test('plugin requests carry no cookie and no browser identity', async t => {
  const h = await setup(t, {})
  assert.deepEqual(h.sentHeaders({ accept: 'application/json', Cookie: 'session=1', 'User-Agent': 'Electron/45' }), { accept: 'application/json', 'User-Agent': 'AgentPetsPlugin/1' })
})

test('a plugin is disabled on its third crash in a row, not before', async t => {
  const h = await setup(t, {})
  h.crash(1)
  h.crash(2)
  assert.ok(!h.calls.includes(`disableCrashed:${ID}`))
  h.crash(3)
  assert.ok(h.calls.includes(`disableCrashed:${ID}`))
  assert.equal(h.suite.feed.unreadCount(ID), 1)
})
