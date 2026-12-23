import assert from 'node:assert/strict'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { PluginInstancePreferences } from '#shared/types/plugin.ts'
import { createPluginService, type PluginService } from '../electron/main/plugin-service.ts'
import type { PluginSuite } from '../electron/main/plugin-suite.ts'
import { fakeBrowserWindow } from './support/fake-electron.mts'
import { pluginPreference, pluginPreferences, registryEntry, writePlugin } from './support/plugin-fixtures.mts'
import { tempDirectory } from './support/temp-dir.mts'
import { fakeWindowPair } from './support/window-pair.mts'

const ID = 'demo-one'
const PANEL_VIEW = { entry: 'ui/index.html', title: { 'zh-TW': 'x', 'en-US': 'x' } }
const FRAME = { x: 0, y: 0, width: 480, height: 600 }
const CONTENT = { x: 0, y: 100, width: 480, height: 500 }

function setup(t: TestContext) {
  const root = tempDirectory(t, 'plugin-service-')
  writePlugin(root, ID, { contributes: { panelView: PANEL_VIEW } })
  const calls: string[] = []
  const state = { developerMode: false, plugins: { [ID]: pluginPreference() } as Record<string, PluginInstancePreferences>, panelVisible: true, token: 1, statusWritable: true }
  const plan = { ok: true, value: { token: 'plan', kind: 'upgrade', requiresReconsent: false, pluginId: ID } }
  let watched: (() => Promise<void> | void) | null = null
  let disableCrashed: ((pluginId: string) => boolean) | null = null
  let created = 0
  let service: PluginService | null = null
  const record = (name: string) => (...args: unknown[]) => { calls.push([name, ...args.filter(arg => typeof arg === 'string')].join(':')) }
  // 只有服務會碰到的方法；其餘控制器各自有測試。
  const suite = {
    registry: {
      list: () => [registryEntry(ID)],
      read: () => [registryEntry(ID)],
      setStatus: () => state.statusWritable,
      planInstallDirectory: async () => plan,
      plan: () => plan.value,
      install: () => { calls.push('install'); return { ok: true, sourceFolder: '/dev/demo', value: { id: ID } } },
      discardPlan: record('discardPlan'),
    },
    preferences: { get: () => pluginPreferences({ ...state.plugins }, { developerMode: state.developerMode }), getPlugin: () => pluginPreference(), updatePlugin: record('preferences.update') },
    developerWatcher: {
      unwatch: record('developerWatcher.unwatch'),
      isWatching: () => watched !== null,
      watch: (_id: string, _folder: string, onChange: () => void) => { watched = onChange; calls.push('watch') },
      clear: () => { watched = null; calls.push('unwatch') },
      destroy: record('developerWatcher.destroy'),
    },
    badges: { syncEnabledPlugins: record('badges'), clearPlugin: () => {} },
    themes: { sweep: record('themes.sweep'), sync: record('themes.sync') },
    localPorts: { clearPlugin: record('localPorts.clear') },
    ...Object.fromEntries(['hostGrants', 'externalLinks', 'network', 'commands', 'messageGuard', 'feed'].map(name => [name, { clearPlugin: () => {} }])),
    broker: { destroy: record('broker.destroy'), recordSystemDiagnostic: record('diagnostic'), clearPlugin: () => {} },
    agentStatus: { destroy: record('agentStatus.destroy') },
    eventSource: { clearPlugin: () => {}, destroy: () => { calls.push(`eventSource.destroy:${service?.suite() === null}`) } },
    host: { sync: (hosts: unknown[]) => { calls.push(`host.sync:${hosts.length}`) }, close: record('host.close') },
    panelView: {
      close: record('panelView.close'),
      closeIfNotAllowed: (allowed: (id: string, revision: string) => boolean) => { calls.push(`panelAllowed:${allowed(ID, '1.0.0:1')}:${allowed(ID, 'old')}`) },
      canOpenToken: (token: number) => token === state.token,
      open: async (options: { pluginId: string; openToken: number }) => {
        calls.push(`panelView.open:${options.pluginId}`)
        return { ok: true, value: { opened: true, openToken: options.openToken } }
      },
    },
  } as unknown as PluginSuite
  const windows = { panel: fakeBrowserWindow({ isDestroyed: () => false, isVisible: () => state.panelVisible, getContentBounds: () => FRAME }), pet: null }
  service = createPluginService({
    windows: fakeWindowPair(windows),
    codeRoot: entry => join(root, entry.id, entry.currentVersion),
    dndEnabled: () => false,
    createSuite: (_contexts, _live, _sync, disable) => { created += 1; disableCrashed = disable; return suite },
    onSkinsChanged: () => { calls.push('skins') },
    onSynced: () => { calls.push('synced') },
  })
  return { service, calls, state, plan, suite, crash: () => disableCrashed!(ID), created: () => created, change: async () => { await watched?.() } }
}

test('dispose releases the controllers in the established order and can run twice', async t => {
  const { service, calls } = setup(t)
  await service.start()
  calls.length = 0
  service.dispose()
  assert.deepEqual(calls, [
    'panelView.close',
    'developerWatcher.destroy',
    'broker.destroy',
    'agentStatus.destroy',
    'host.close',
    // 釋放過程中的回呼已經看不到這組控制器。
    'eventSource.destroy:true',
  ])
  assert.equal(service.suite(), null)
  assert.equal(service.contexts.all().size, 0)
  assert.equal(service.contexts.preferences(), null)
  service.dispose()
  assert.equal(calls.length, 6)
})

test('start builds the controllers once and loads the installed plugins', async t => {
  const { service, created } = setup(t)
  assert.equal(service.suite(), null)
  await service.start()
  await service.start()
  assert.equal(created(), 1)
  assert.ok(service.suite())
  assert.ok(service.contexts.root(ID))
})

test('sync brings every controller to the new state', async t => {
  const { service, calls, state } = setup(t)
  await service.start()
  calls.length = 0
  await service.sync()
  assert.deepEqual(calls, ['themes.sync', 'badges', 'unwatch', 'panelAllowed:true:false', 'host.sync:1', 'synced'])
  calls.length = 0
  state.plugins[ID] = pluginPreference({ enabled: false })
  await service.sync()
  assert.deepEqual(calls, [`localPorts.clear:${ID}`, 'themes.sync', 'badges', 'unwatch', 'panelAllowed:false:false', 'host.sync:0', 'synced'])
})

test('a plugin view opens only for an enabled plugin, a visible panel, the current token and a frame inside the panel', async t => {
  const { service, calls, state } = setup(t)
  const open = (id = ID, token = 1, frame: unknown = FRAME) => service.openPanelView(id, token, frame, CONTENT)
  assert.deepEqual(await open(), { ok: false, error: 'not_permitted' })
  await service.start()
  assert.deepEqual(await open('unknown-plugin'), { ok: false, error: 'not_permitted' })
  assert.deepEqual(await open(ID, 2), { ok: false, error: 'invalid_request' })
  assert.deepEqual(await open(ID, 1, null), { ok: false, error: 'panel_unavailable' })
  assert.deepEqual(await open(ID, 1, { ...FRAME, width: 9_999 }), { ok: false, error: 'panel_unavailable' })
  state.panelVisible = false
  assert.deepEqual(await open(), { ok: false, error: 'panel_unavailable' })
  state.panelVisible = true
  assert.ok(!calls.includes('panelView.close:replaced'))
  assert.deepEqual(await open(), { ok: true, value: { opened: true, openToken: 1 } })
  assert.deepEqual(calls.slice(-2), ['panelView.close:replaced', `panelView.open:${ID}`])
  state.plugins[ID] = pluginPreference({ enabled: false })
  await service.sync()
  assert.deepEqual(await open(), { ok: false, error: 'disabled' })
})

test('developer folders are watched only in developer mode and reload without asking for new permissions', async t => {
  const { service, calls, state, plan, change } = setup(t)
  await service.start()
  await service.install('plan', { permissions: false, signature: false })
  assert.ok(!calls.includes('watch'))
  state.developerMode = true
  await service.sync()
  await service.sync()
  assert.equal(calls.filter(call => call === 'watch').length, 1)
  calls.length = 0

  await change()
  assert.equal(calls.filter(call => call === 'install').length, 1)
  plan.value.requiresReconsent = true
  await change()
  plan.value.requiresReconsent = false
  plan.value.pluginId = 'someone-else'
  await change()
  plan.ok = false
  await change()
  assert.equal(calls.filter(call => call === 'install').length, 1)
  assert.equal(calls.filter(call => call === 'discardPlan:plan').length, 2)
  assert.deepEqual(calls.filter(call => call.startsWith('diagnostic')), [
    `diagnostic:${ID}:not_permitted:developer.reload`,
    `diagnostic:${ID}:invalid_request:developer.reload`,
    `diagnostic:${ID}:invalid_request:developer.reload`,
  ])
})

test('a plugin removed while its developer folder is being read is not installed again', async t => {
  const { service, calls, state, suite, change } = setup(t)
  state.developerMode = true
  await service.start()
  await service.install('plan', { permissions: false, signature: false })
  const planned = Promise.withResolvers<void>()
  const read = suite.registry.planInstallDirectory.bind(suite.registry)
  suite.registry.planInstallDirectory = async folder => { await planned.promise; return read(folder) }
  Object.assign(suite.registry, { remove: () => ({ ok: true, value: { removed: true, keptData: true } }) })
  Object.assign(suite.broker, { removePlugin: () => {} })
  Object.assign(suite, { secrets: { remove: () => {} } })
  Object.assign(suite.themes, { removePlugin: () => {} })
  calls.length = 0
  const reloading = change()
  assert.equal((await service.remove(ID, true)).ok, true)
  planned.resolve()
  await reloading
  assert.ok(!calls.includes('install'))
  assert.ok(calls.includes('discardPlan:plan'))
})

test('a developer folder read when developer mode is turned off is not installed', async t => {
  const { service, calls, state, suite, change } = setup(t)
  state.developerMode = true
  await service.start()
  await service.install('plan', { permissions: false, signature: false })
  const read = suite.registry.planInstallDirectory.bind(suite.registry)
  suite.registry.planInstallDirectory = async folder => { state.developerMode = false; return read(folder) }
  calls.length = 0
  await change()
  assert.ok(!calls.includes('install'))
})

test('a crashed plugin is disabled even when its status cannot be written, and the failure is reported', async t => {
  const { service, calls, state, crash } = setup(t)
  await service.start()
  calls.length = 0
  assert.equal(crash(), true)
  state.statusWritable = false
  assert.equal(crash(), false)
  assert.equal(calls.filter(call => call === `preferences.update:${ID}`).length, 2)
  assert.ok(!calls.includes('synced'), 'the sync is deferred out of the crash callback')
  await new Promise(resolve => setTimeout(resolve, 0))
  await service.sync()
  assert.ok(calls.includes('synced'))
})

test('a developer folder read across a restart of the plugin services is not installed', async t => {
  const { service, calls, state, suite, change } = setup(t)
  state.developerMode = true
  await service.start()
  await service.install('plan', { permissions: false, signature: false })
  const planned = Promise.withResolvers<void>()
  const read = suite.registry.planInstallDirectory.bind(suite.registry)
  suite.registry.planInstallDirectory = async folder => { await planned.promise; return read(folder) }
  calls.length = 0
  const reloading = change()
  service.dispose()
  planned.resolve()
  await reloading
  assert.ok(!calls.includes('install'))
  assert.ok(calls.includes('discardPlan:plan'))
})
