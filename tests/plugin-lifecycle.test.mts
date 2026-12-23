// 真實的清單、偏好、秘密、佈景與執行條件，只替換 Electron；檢查移除、重裝與檔案讀不到時不會誤刪或誤繼承。
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { MessageBoxReturnValue } from 'electron'
import { createPluginService, type PluginServiceDeps } from '../electron/main/plugin-service.ts'
import { createPluginSuite, type PluginSuiteDeps } from '../electron/main/plugin-suite.ts'
import { prepareUserImage } from '../electron/panel-theme-images.ts'
import { fakeBrowserWindow } from './support/fake-electron.mts'
import { invalid } from './support/invalid.mts'
import { DARK_COLORS, LIGHT_COLORS, png, theme } from './support/panel-theme-fixtures.mts'
import { pluginArchive, testManifest } from './support/plugin-fixtures.mts'
import { tempDirectory } from './support/temp-dir.mts'
import { fakeWindowPair } from './support/window-pair.mts'

const ID = 'demo-one'
const HOST = 'x.example.com'
const ALLOW = 0
const DENY = 1

function archive(overrides: Parameters<typeof testManifest>[0] = {}, files: Record<string, string | Uint8Array> = {}) {
  return pluginArchive(testManifest({
    id: ID, entry: 'main.js', permissions: { network: { hosts: ['api.example.com'], userGranted: true }, secrets: ['token'] }, ...overrides,
  }), { 'main.js': 'x', ...files })
}

function start(root: string) {
  const state = { answer: ALLOW, dialogs: 0, skinChanges: 0, duringDialog: async () => {} }
  const versionRoot = (id: string, version: string) => join(root, 'plugins', id, version)
  const windows = fakeWindowPair({ panel: fakeBrowserWindow({ isDestroyed: () => false }) })
  const networkSession = {
    setPermissionCheckHandler: () => {}, setPermissionRequestHandler: () => {}, setDevicePermissionHandler: () => {},
    webRequest: { onBeforeSendHeaders: () => {}, onHeadersReceived: () => {} },
  }
  const createSuite: PluginServiceDeps['createSuite'] = (contexts, live, sync, disableCrashed) => createPluginSuite({
    userDataDirectory: root, versionRoot, uiPreloadPath: '/preload.js', tokensCss: '', windows, contexts, live, sync, disableCrashed,
    electron: {
      nativeTheme: { shouldUseDarkColors: false },
      session: { fromPartition: () => networkSession },
      safeStorage: { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret', encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString() },
    },
    showDialog: async (): Promise<MessageBoxReturnValue> => {
      state.dialogs += 1
      const { answer } = state
      await state.duringDialog()
      return { response: answer, checkboxChecked: false }
    },
    createHostWindow: () => ({ sync: () => {}, close: () => {} }),
    lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    ports: {}, translate: (key: string) => key, locale: { value: 'en-US' }, log: () => {}, dndEnabled: () => false,
    rendererOrigin: () => null, send: new Proxy({}, { get: () => () => {} }),
  } as unknown as PluginSuiteDeps)
  const service = createPluginService({
    windows, versionRoot, createSuite, dndEnabled: () => false, onSkinsChanged: () => { state.skinChanges += 1 }, onSynced: () => {},
  })
  let requests = 0
  const suite = () => service.suite()!
  return {
    state, service, suite,
    install: async (bytes: Uint8Array) => {
      const plan = suite().registry.planInstall(bytes)
      assert.ok(plan.ok)
      return service.install(plan.value.token, { permissions: true, signature: true })
    },
    enable: async () => {
      await service.updateGlobal({ pluginsEnabled: true, developerMode: true })
      assert.equal((await service.updatePlugin(ID, { enabled: true })).ok, true)
    },
    requestHost: async () => await suite().broker.handle(ID, { id: `rpc-${requests += 1}`, method: 'net.requestHost', args: [HOST, 'why'] }) as { ok: boolean; error?: string },
  }
}

async function running(t: TestContext, bytes = archive()) {
  const root = fs.realpathSync(tempDirectory(t, 'plugin-lifecycle-'))
  const app = start(root)
  await app.service.start()
  assert.equal((await app.install(bytes)).ok, true)
  await app.enable()
  return { root, ...app }
}

/** 換成同名資料夾，讀取就會失敗；回傳的函式把檔案放回去。 */
function breakRegistry(root: string): () => void {
  const file = join(root, 'plugins', 'registry.json')
  fs.renameSync(file, `${file}.aside`)
  fs.mkdirSync(file)
  return () => { fs.rmdirSync(file); fs.renameSync(`${file}.aside`, file) }
}

test('an update that cannot read the registry keeps the plugin secrets', async t => {
  const app = await running(t)
  const { registry, secrets } = app.suite()
  secrets.set(ID, 'token', 'mine', ['token'])
  const plan = registry.planInstall(archive({ version: '1.1.0' }))
  assert.ok(plan.ok)
  const repair = breakRegistry(app.root)
  assert.deepEqual(await app.service.install(plan.value.token, { permissions: true, signature: true }), { ok: false, error: 'registry_unavailable' })
  repair()
  assert.equal(secrets.has(ID, 'token'), true)
})

const REF = { pluginId: ID, themeId: 'aurora' }

async function runningWithImage(t: TestContext) {
  const userImage = { allowed: true, overlay: { color: '#eef6f6', opacity: 0.9 } }
  const panelThemes = [theme({ modes: { light: { colors: LIGHT_COLORS, userImage }, dark: { colors: DARK_COLORS } } })]
  const app = await running(t, archive({ contributes: invalid({ panelThemes }) }))
  const { themes } = app.suite()
  themes.setSlot('light', REF)
  const image = prepareUserImage(png(128, 128))
  assert.ok(image.ok)
  assert.equal(themes.setUserImage(REF, 'light', image), null)
  const images = () => fs.readdirSync(join(app.root, 'panel-theme-images', ID)).length
  assert.equal(images(), 1)
  return { ...app, images }
}

test('an unreadable registry deletes no background image and no chosen theme', async t => {
  const app = await runningWithImage(t)
  const slot = () => (JSON.parse(fs.readFileSync(join(app.root, 'panel-theme.json'), 'utf8')) as { slots: { light: unknown } }).slots.light
  const repairSync = breakRegistry(app.root)
  await app.service.sync()
  repairSync()
  await app.service.sync()
  assert.deepEqual([app.images(), slot()], [1, REF])

  app.service.dispose()
  const repairStart = breakRegistry(app.root)
  const next = start(app.root)
  await next.service.start()
  repairStart()
  await next.service.sync()
  assert.deepEqual([app.images(), slot()], [1, REF])
})

test('background images survive a corrupt theme file even after it is written again', async t => {
  const app = await runningWithImage(t)
  app.service.dispose()
  fs.writeFileSync(join(app.root, 'panel-theme.json'), '{ broken')
  const second = start(app.root)
  await second.service.start()
  second.suite().themes.setSlot('dark', REF)
  second.service.dispose()
  await start(app.root).service.start()
  assert.equal(app.images(), 1)
})

test('removing a plugin revokes its grants even when its preferences cannot be deleted', async t => {
  const app = await running(t)
  assert.equal((await app.requestHost()).ok, true)
  const { preferences } = app.suite()
  t.mock.method(preferences, 'removePlugin', () => { throw new Error('EBUSY') })
  assert.equal((await app.service.remove(ID, false)).ok, false)
  await app.install(archive())
  const context = app.service.contexts.get(ID)
  assert.deepEqual([context?.enabled, context?.grantedHosts], [false, ['api.example.com']])
})

test('a removal the registry refuses gives the plugin its grants back', async t => {
  const app = await running(t)
  assert.equal((await app.requestHost()).ok, true)
  const { registry, preferences } = app.suite()
  t.mock.method(registry, 'remove', () => ({ ok: false, error: 'install_failed' }))
  assert.equal((await app.service.remove(ID, false)).ok, false)
  const { enabled, grantedHosts } = preferences.getPlugin(ID)
  assert.deepEqual([enabled, grantedHosts], [true, [HOST]])
})

test('a plugin being removed cannot ask for a host', async t => {
  const app = await running(t)
  const removing = app.service.remove(ID, false)
  assert.equal((await app.requestHost()).error, 'disabled')
  await removing
  assert.equal(app.state.dialogs, 0)
  assert.equal(app.suite().preferences.get().plugins[ID], undefined)
})

test('an answer to the previous installation neither grants nor refuses the next one', async t => {
  for (const answer of [ALLOW, DENY]) {
    const app = await running(t)
    app.state.answer = answer
    app.state.duringDialog = async () => {
      app.state.duringDialog = async () => {}
      await app.service.remove(ID, false)
      await app.install(archive())
      await app.enable()
    }
    assert.equal((await app.requestHost()).error, 'disabled')
    assert.deepEqual(app.suite().preferences.getPlugin(ID).grantedHosts, [])
    app.state.answer = ALLOW
    assert.equal((await app.requestHost()).ok, true)
    assert.equal(app.state.dialogs, 2)
  }
})

test('reinstalling the same version with a new skin image announces it', async t => {
  const skins = [{ id: 'cat', displayName: { 'zh-TW': 'c', 'en-US': 'c' }, spritesheet: 'cat.png', kind: 'animal' as const }]
  const app = await running(t, archive({ contributes: { skins } }, { 'cat.png': png(64, 64) }))
  const before = app.service.contexts.revision(ID)
  app.state.skinChanges = 0
  while (Date.now() <= Number(before?.split(':')[1])) await new Promise(resolve => setImmediate(resolve))
  await app.install(archive({ contributes: { skins } }, { 'cat.png': png(128, 128) }))
  assert.equal(app.state.skinChanges, 1)
  assert.notEqual(app.service.contexts.revision(ID), before)
})
