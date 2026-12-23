import { createPathPicker } from '../electron/ipc/path-picker.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createPluginOperations } from '../electron/main/plugin-operations.ts'
import type { PluginSuite } from '../electron/main/plugin-suite.ts'
import { DEFAULT_PLUGIN_PREFERENCES } from '../electron/plugin-preferences.ts'
import type { PluginPanelPlugin } from '#shared/types/plugin.ts'
import type { PluginInstallIpcDependencies } from '../electron/ipc/plugin-install.ts'
import { createPluginInstallIpc } from '../electron/ipc/plugin-install.ts'
import { fakeBrowserWindow } from './support/fake-electron.mts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { ipcEvent, ipcWindows } from './support/ipc-harness.mts'

function fixture() {
  const { ipcMain, handlers } = createFakeIpcMain()
  const calls: string[] = []
  const panelEvent = ipcEvent('panel')
  const developerSourceFolders = new Map<string, string>()
  const plans = new Set<string>()
  const failures = { secrets: false, preferences: false }
  let dialogResult = { canceled: false, filePaths: ['/fixture/plugin.agentpet-plugin'] }
  const plan = { token: 'fixture-plan', kind: 'new', pluginId: 'sample-plugin', version: '1.0.0' }
  const plugin = { id: 'sample-plugin', currentVersion: '1.0.0' }
  const panelPlugin: PluginPanelPlugin = {
    ...plugin,
    status: 'enabled',
    installedAt: 0,
    grantedPermissions: {},
    manifest: null,
    development: false,
    preference: { enabled: true, muted: false, rateLimitPer10Min: 30, targetPetId: null, grantedHosts: [] },
  }
  const removal = { ok: true }
  const registry = {
    list: () => [plugin],
    read: () => [plugin],
    planInstall: () => { plans.add(plan.token); return { ok: true, value: plan } },
    planInstallDirectory: () => ({ ok: true, value: { ...plan, token: 'folder-plan' } }),
    plan: (token: string) => (plans.has(token) ? { ...plan, token } : null),
    install: (token: string) => {
      calls.push(`install:${token}`)
      plans.delete(token)
      return { ok: true, value: plugin }
    },
    remove: (pluginId: string, keepData: boolean) => {
      calls.push(`remove:${pluginId}:${keepData}`)
      return removal.ok ? { ok: true, value: { removed: true } } : { ok: false, error: 'install_failed' }
    },
  }
  const preferences = {
    get: () => ({ developerMode: true }),
    getPlugin: () => ({ enabled: true, grantedHosts: ['api.example.com'] }),
    updatePlugin: (pluginId: string) => {
      calls.push(`preferences:update:${pluginId}`)
      return { preferences: null, replaced: { enabled: true, grantedHosts: [] } }
    },
    removePlugin: (pluginId: string) => {
      if (failures.preferences) throw new Error('read-only')
      calls.push(`preferences:remove:${pluginId}`)
    },
  }
  const panelWindow = fakeBrowserWindow({ isDestroyed: () => false })
  const memory = { clearPlugin: () => {} }
  // 只有安裝、移除與診斷會碰到的方法。
  const suite = {
    registry,
    preferences,
    developerWatcher: { unwatch: (id: string) => { calls.push(`unwatch:${id}`) } },
    secrets: {
      remove: (id: string) => {
        if (failures.secrets) throw new Error('unsafe file')
        calls.push(`secrets:remove:${id}`)
      },
    },
    broker: { ...memory, removePlugin: (id: string, keepData: boolean) => { calls.push(`broker:remove:${id}:${keepData}`) }, listLogs: () => [], listDiagnostics: () => [] },
    feed: { clear: (id: string) => { calls.push(`feed:clear:${id}`); return 1 }, clearPlugin: () => {} },
    hostGrants: memory, localPorts: memory, externalLinks: memory, network: memory, commands: memory, messageGuard: memory, badges: memory, eventSource: memory,
    themes: { removePlugin: (id: string) => { calls.push(`forget:${id}`) } },
  } as unknown as PluginSuite
  const plugins = createPluginOperations({
    suite: () => suite,
    contexts: {
      get: () => null,
      all: () => new Map(),
      preferences: () => null,
      markEnabled: () => {},
      markDisabled: () => {},
      retire: () => {},
      panelSnapshot: async () => ({ ok: true, value: { preferences: DEFAULT_PLUGIN_PREFERENCES, plugins: [panelPlugin] } }),
    },
    sync: async () => { calls.push('host:sync') },
    sourceFolders: developerSourceFolders,
  })
  const deps: PluginInstallIpcDependencies = {
    suite: () => suite,
    plugins,
    paths: createPathPicker({
      isOpen: () => false,
      showOpenDialog: async (_window, options) => {
        calls.push(`dialog:${options.properties!.join(',')}`)
        return dialogResult
      },
      showSaveDialog: async () => ({ canceled: true, filePath: '' }),
    }, () => panelWindow),
    translate: key => key,
    // fs/promises 的 lstat 回傳完整 Stats，這裡只提供受測程式讀取的三個成員。
    fs: {
      lstat: async () => ({ isFile: () => true, isSymbolicLink: () => false, size: 32 }),
      readFile: async () => new Uint8Array([1, 2, 3]),
    } as unknown as PluginInstallIpcDependencies['fs'],
  }
  registerIpc(ipcMain, ipcWindows, { pluginInstall: createPluginInstallIpc(deps) })
  return {
    handlers,
    panelEvent,
    panelPlugin,
    calls,
    registry,
    developerSourceFolders,
    removal,
    failures,
    setDialogResult(value: typeof dialogResult) { dialogResult = value },
  }
}

test('plugin archive picker validates a regular bounded file and remembers the install token', async () => {
  const state = fixture()
  const select = state.handlers.get('plugin-install-select')!
  assert.deepEqual(await select(state.panelEvent), {
    ok: true,
    value: { token: 'fixture-plan', kind: 'new', pluginId: 'sample-plugin', version: '1.0.0' },
  })
  assert.equal(state.registry.plan('fixture-plan')?.pluginId, 'sample-plugin')
  assert.equal(state.calls.includes('dialog:openFile'), true)
})

test('plugin install confirmation clears the pending plan and syncs the installed snapshot', async () => {
  const state = fixture()
  await state.handlers.get('plugin-install-select')!(state.panelEvent)
  state.calls.length = 0
  const confirm = state.handlers.get('plugin-install-confirm')!
  assert.deepEqual(await confirm(state.panelEvent, 'fixture-plan', false, false), {
    ok: true,
    value: state.panelPlugin,
  })
  assert.equal(state.registry.plan('fixture-plan'), null)
  assert.deepEqual(state.calls, [
    'preferences:update:sample-plugin',
    'install:fixture-plan',
    'unwatch:sample-plugin',
    'host:sync',
  ])
  assert.deepEqual(await confirm(state.panelEvent, 'fixture-plan', false, false), { ok: false, error: 'plan_not_found' })
})

test('plugin removal clears runtime grants and preserves or removes preferences by choice', async () => {
  const state = fixture()
  const remove = state.handlers.get('plugin-remove')!
  assert.deepEqual(await remove(state.panelEvent, 'sample-plugin', true), {
    ok: true,
    value: { removed: true },
  })
  assert.deepEqual(state.calls, [
    'remove:sample-plugin:true',
    'unwatch:sample-plugin',
    'broker:remove:sample-plugin:true',
    'forget:sample-plugin',
    'secrets:remove:sample-plugin',
    'host:sync',
  ])

  state.calls.length = 0
  assert.deepEqual(await remove(state.panelEvent, 'sample-plugin', false), {
    ok: true,
    value: { removed: true },
  })
  assert.ok(state.calls.includes('preferences:remove:sample-plugin'))
  assert.ok(state.calls.includes('feed:clear:sample-plugin'))
})

test('a removal the registry refuses leaves the plugin secrets in place', async () => {
  const state = fixture()
  state.removal.ok = false
  const remove = state.handlers.get('plugin-remove')!
  assert.deepEqual(await remove(state.panelEvent, 'sample-plugin', true), { ok: false, error: 'install_failed' })
  assert.deepEqual(state.calls, ['remove:sample-plugin:true'])
})

test('a cleanup that fails after the removal committed is reported once everything else is done', async () => {
  const state = fixture()
  const remove = state.handlers.get('plugin-remove')!
  state.failures.secrets = true
  assert.deepEqual(await remove(state.panelEvent, 'sample-plugin', true), { ok: false, error: 'plugin_action_failed' })
  assert.equal(state.calls.at(-1), 'host:sync')

  state.calls.length = 0
  state.failures.preferences = true
  assert.deepEqual(await remove(state.panelEvent, 'sample-plugin', false), { ok: false, error: 'plugin_action_failed' })
  assert.deepEqual(state.calls.slice(-2), ['feed:clear:sample-plugin', 'host:sync'])
})
