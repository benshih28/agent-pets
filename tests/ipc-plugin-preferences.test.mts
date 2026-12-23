import assert from 'node:assert/strict'
import test from 'node:test'
import type { PluginPreferencesIpcDependencies } from '../electron/ipc/plugin-preferences.ts'
import { createPluginPreferencesIpc } from '../electron/ipc/plugin-preferences.ts'
import { createPluginOperations } from '../electron/main/plugin-operations.ts'
import type { PluginContext, PluginPreferences } from '../electron/main/plugin-contexts.ts'
import type { PluginSuite } from '../electron/main/plugin-suite.ts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { ipcEvent, ipcWindows } from './support/ipc-harness.mts'


function fixture() {
  const { ipcMain, handlers } = createFakeIpcMain()
  const calls: string[] = []
  const panelEvent = ipcEvent('panel')
  let enabledCount = 0
  let maxEnabled = 1
  let statusWritable = true
  let preferences = {
    onlineCatalogEnabled: false,
    catalogUrl: 'https://catalog.invalid/index.json',
    dailyUpdateCheck: false,
  }
  const registry = {
    read: () => [{ id: 'sample-plugin' }],
    setStatus: (id: string, status: string) => {
      calls.push(`status:${id}:${status}`)
      return statusWritable
    },
  }
  const store = {
    get: () => preferences,
    updateGlobal: (patch: Record<string, unknown>) => {
      preferences = { ...preferences, ...patch } as typeof preferences
      calls.push('global:update')
      return preferences
    },
    getPlugin: () => ({ enabled: false }),
    updatePlugin: (pluginId: string, patch: Record<string, unknown>) => {
      calls.push(`plugin:update:${pluginId}:${String(patch.enabled)}`)
      return { preferences, replaced: { enabled: false, grantedHosts: [] } }
    },
  }
  const suite = { registry, preferences: store } as unknown as PluginSuite
  const plugins = createPluginOperations({
    suite: () => suite,
    contexts: {
      get: () => null,
      all: () => new Map(Array.from({ length: enabledCount }, (_, index) => [`other-${index}`, { enabled: true } as PluginContext])),
      preferences: () => ({ resources: { maxEnabledPlugins: maxEnabled } }) as PluginPreferences,
      markEnabled: id => { calls.push(`order:enabled:${id}`) },
      markDisabled: id => { calls.push(`order:disabled:${id}`) },
      retire: () => {},
      panelSnapshot: async () => ({ ok: false, error: 'plugin_service_unavailable' }),
    },
    sync: async () => { calls.push('host:sync') },
    sourceFolders: new Map(),
  })
  const deps: PluginPreferencesIpcDependencies = {
    plugins,
    checkCatalogIfDue: () => calls.push('catalog:check'),
  }
  registerIpc(ipcMain, ipcWindows, { pluginPreferences: createPluginPreferencesIpc(deps) })
  return { handlers, panelEvent, calls, breakStatusWrites: () => { statusWritable = false }, setEnabledCount: (value: number) => { enabledCount = value }, setMaxEnabled: (value: number) => { maxEnabled = value } }
}

test('global plugin preferences sync the host and schedule opted-in checks', async () => {
  const state = fixture()
  const handler = state.handlers.get('plugin-preferences-global-set')!
  assert.deepEqual(await handler(state.panelEvent, { onlineCatalogEnabled: true, dailyUpdateCheck: true }), {
    ok: true,
    value: {
      onlineCatalogEnabled: true,
      catalogUrl: 'https://catalog.invalid/index.json',
      dailyUpdateCheck: true,
    },
  })
  assert.deepEqual(state.calls, ['global:update', 'host:sync', 'catalog:check'])
})

test('plugin enable preferences enforce the limit and update registry order only after acceptance', async () => {
  const state = fixture()
  const handler = state.handlers.get('plugin-preferences-instance-set')!
  state.setEnabledCount(1)
  assert.deepEqual(await handler(state.panelEvent, 'sample-plugin', { enabled: true }), {
    ok: false,
    error: 'too_many_enabled',
  })
  assert.deepEqual(state.calls, [])

  state.setEnabledCount(0)
  assert.deepEqual(await handler(state.panelEvent, 'sample-plugin', { enabled: true }), {
    ok: true,
    value: {
      onlineCatalogEnabled: false,
      catalogUrl: 'https://catalog.invalid/index.json',
      dailyUpdateCheck: false,
    },
  })
  assert.deepEqual(state.calls, [
    'plugin:update:sample-plugin:true',
    'status:sample-plugin:enabled',
    'order:enabled:sample-plugin',
    'host:sync',
  ])
})

test('a status that cannot be written is reported instead of answering ok', async () => {
  const state = fixture()
  state.breakStatusWrites()
  const handler = state.handlers.get('plugin-preferences-instance-set')!
  assert.deepEqual(await handler(state.panelEvent, 'sample-plugin', { enabled: true }), {
    ok: false,
    error: 'registry_unavailable',
  })
  assert.deepEqual(state.calls, [
    'plugin:update:sample-plugin:true',
    'status:sample-plugin:enabled',
    'plugin:update:sample-plugin:false',
  ], 'the preference goes back and nothing else is applied')
})

test('a plugin can still be disabled when its status cannot be written', async () => {
  const state = fixture()
  state.breakStatusWrites()
  const handler = state.handlers.get('plugin-preferences-instance-set')!
  const result = await handler(state.panelEvent, 'sample-plugin', { enabled: false }) as { ok: boolean }
  assert.equal(result.ok, true)
  assert.deepEqual(state.calls, [
    'plugin:update:sample-plugin:false',
    'status:sample-plugin:installed',
    'order:disabled:sample-plugin',
    'host:sync',
  ])
})
