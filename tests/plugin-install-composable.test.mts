import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { computed, ref } from 'vue'
import type { PluginInstallPlan, PluginPanelPlugin } from '#shared/types/plugin.ts'
import type { PluginCatalogPanelItem } from '#shared/types/plugin-catalog.ts'
import { installBackend } from '../src/backend.ts'
import { createBusyScopes, createPluginActionRunner, pluginScope } from '../src/composables/plugin/panel-deps.ts'
import { usePluginInstall } from '../src/composables/plugin/usePluginInstall.ts'
import { flush, mountComposable, useFakeBackend } from './support/composable-mount.mts'
import type { ApiOverrides } from './support/fake-electron-api.mts'

afterEach(() => installBackend(undefined))

function plan(pluginId: string, patch: Partial<Record<string, unknown>> = {}): PluginInstallPlan {
  return {
    kind: 'new', token: `token-${pluginId}`, pluginId, name: { 'zh-TW': pluginId, 'en-US': pluginId }, version: '1.0.0', author: 'a',
    permissions: {}, contributes: {}, addedPermissions: [], requiresReconsent: false, ...patch,
  } as PluginInstallPlan
}
const item = (id: string) => ({ plugin: { id, name: { 'zh-TW': `插件 ${id}`, 'en-US': `Plugin ${id}` } }, latestVersion: { version: '2.0.0' }, updateAvailable: true }) as unknown as PluginCatalogPanelItem
const ok = <T,>(value: T) => ({ ok: true as const, value })
const plugin = { id: 'alpha' } as PluginPanelPlugin

function setup(api: ApiOverrides = {}, updatable: PluginCatalogPanelItem[] = []) {
  const fake = useFakeBackend({
    installPluginFromCatalog: (id: never) => Promise.resolve(ok(plan(id))),
    ...api,
  })
  const errors: unknown[][] = []
  const statuses: unknown[] = []
  const events: string[] = []
  const busy = createBusyScopes()
  const setError = (...args: unknown[]) => { errors.push(args) }
  const { result, unmount } = mountComposable(() => usePluginInstall({
    enabledGlobally: computed(() => true),
    catalogLoadedAt: ref(1),
    updatableItems: computed(() => updatable),
    busy,
    feedback: { setError, setStatus: text => { statuses.push(text) } },
    runPluginAction: createPluginActionRunner(busy.setBusy, setError),
    pluginName: value => value.id,
    loadPluginCatalog: async () => { events.push('catalog') },
    enableInstalledPlugin: async () => {},
    refreshPanel: async () => { events.push('refresh') },
  }))
  const catalogCalls = () => fake.callsOf('installPluginFromCatalog').map(call => call.args[0])
  return { install: result, unmount, fake, errors, statuses, events, busy, catalogCalls }
}

test('picking an archive replaces the shown plan, and cancelling is not an error', async () => {
  const replies = [ok(plan('one')), { ok: false, error: 'invalid_request', cancelled: true }, { ok: false, error: 'invalid_archive' }]
  const h = setup({ selectPluginArchive: () => Promise.resolve(replies.shift()) })
  await h.install.selectArchive()
  assert.equal(h.install.pendingPluginName.value, 'one')
  await h.install.selectArchive()
  assert.equal(h.install.pendingPlan.value, null)
  assert.deepEqual(h.errors, [])
  await h.install.selectArchive()
  assert.deepEqual(h.errors, [['invalid_archive', undefined, undefined, undefined]])
  h.unmount()
})

test('only the developer folder passes the diagnostic on', async () => {
  const failed = () => Promise.resolve({ ok: false, error: 'invalid_manifest', diagnostic: 'name missing' })
  const h = setup({ selectPluginArchive: failed, selectPluginFolder: failed })
  await h.install.selectArchive()
  await h.install.selectDeveloperFolder()
  assert.deepEqual(h.errors, [['invalid_manifest', undefined, undefined, undefined], ['invalid_manifest', undefined, 'name missing', undefined]])
  h.unmount()
})

test('confirming sends the consent flags of the plan and then refreshes', async () => {
  const h = setup({
    selectPluginArchive: () => Promise.resolve(ok(plan('one', { requiresReconsent: true, requiresSignatureConfirmation: true }))),
    installPluginPlan: () => Promise.resolve(ok(plugin)),
  })
  await h.install.selectArchive()
  await h.install.confirmInstall()
  assert.deepEqual(h.fake.callsOf('installPluginPlan')[0].args, ['token-one', true, true])
  assert.equal(h.install.pendingPlan.value, null)
  assert.deepEqual(h.events, ['catalog', 'refresh'])
  assert.equal(h.statuses.length, 1)
  h.unmount()
})

test('a failed install keeps the plan open', async () => {
  const h = setup({
    selectPluginArchive: () => Promise.resolve(ok(plan('one'))),
    installPluginPlan: () => Promise.resolve({ ok: false, error: 'install_failed' }),
  })
  await h.install.selectArchive()
  await h.install.confirmInstall()
  assert.equal(h.install.pendingPlan.value?.pluginId, 'one')
  assert.deepEqual(h.errors.map(args => args[0]), ['install_failed'])
  assert.deepEqual(h.events, [])
  h.unmount()
})

test('an incompatible plan and a second click while busy send nothing', async () => {
  const incompatible = setup({ selectPluginArchive: () => Promise.resolve(ok(plan('one', { kind: 'incompatible' }))) })
  await incompatible.install.selectArchive()
  assert.equal(incompatible.install.hasCompatiblePlan.value, false)
  await incompatible.install.confirmInstall()
  assert.equal(incompatible.fake.callsOf('installPluginPlan').length, 0)
  incompatible.unmount()

  const slow = setup({ selectPluginArchive: () => Promise.resolve(ok(plan('one'))), installPluginPlan: () => new Promise(() => {}) })
  await slow.install.selectArchive()
  void slow.install.confirmInstall()
  void slow.install.confirmInstall()
  void slow.install.selectArchive()
  await flush()
  assert.equal(slow.fake.callsOf('installPluginPlan').length, 1)
  assert.equal(slow.fake.callsOf('selectPluginArchive').length, 1)
  assert.equal(slow.install.pendingPlan.value?.pluginId, 'one')
  slow.unmount()
})

test('update all opens one confirmation at a time and never installs on its own', async () => {
  const h = setup({}, [item('one'), item('two')])
  await h.install.updateAllCatalogPlugins()
  await flush()
  assert.deepEqual(h.catalogCalls(), ['one'])
  await h.install.updateAllCatalogPlugins()
  assert.deepEqual(h.catalogCalls(), ['one'], 'ignored while a plan is open')
  h.install.pendingPlan.value = null
  await flush()
  assert.deepEqual(h.catalogCalls(), ['one', 'two'])
  assert.equal(h.install.pendingPluginName.value, 'two')
  h.install.pendingPlan.value = null
  await flush()
  assert.deepEqual(h.catalogCalls(), ['one', 'two'])
  assert.equal(h.fake.callsOf('installPluginPlan').length, 0)
  h.unmount()
})

test('update all moves on after a failed download and after a completed install', async () => {
  const h = setup({
    installPluginFromCatalog: (id: never) => Promise.resolve(id === 'one' ? { ok: false, error: 'catalog_unavailable' } : ok(plan(id))),
    installPluginPlan: () => Promise.resolve(ok(plugin)),
  }, [item('one'), item('two'), item('three')])
  h.install.updateAllCatalogPlugins()
  await flush()
  assert.deepEqual(h.catalogCalls(), ['one', 'two'])
  assert.equal(h.errors.length, 1)
  assert.match(String(h.errors[0]?.[3]), /one$/, 'the message names the plugin that failed')
  assert.equal(h.install.pendingPluginName.value, 'two')
  await h.install.confirmInstall()
  await flush()
  assert.deepEqual(h.catalogCalls(), ['one', 'two', 'three'])
  assert.equal(h.install.pendingPluginName.value, 'three')
  assert.equal(h.fake.callsOf('installPluginPlan').length, 1)
  h.unmount()
})

test('an update shows the added permissions apart from the ones already granted', async () => {
  const permissions = { network: { hosts: ['old.example', 'new.example'] } }
  const h = setup({
    selectPluginArchive: () => Promise.resolve(ok(plan('one', { kind: 'update', permissions, requiresReconsent: true, addedPermissions: ['network:new.example'] }))),
  })
  await h.install.selectArchive()
  const sections = h.install.pendingPermissionSections.value
  assert.equal(sections.isUpdate, true)
  assert.equal(sections.existingCount, 1)
  assert.match(JSON.stringify(sections.added), /new\.example/)
  assert.doesNotMatch(JSON.stringify(sections.added), /old\.example/)
  assert.match(JSON.stringify(sections.existing), /old\.example/)
  assert.deepEqual(h.install.installAcknowledgements.value, ['added-network'])
  h.unmount()
})

test('removal keeps data by default, and a failure still reloads the list', async () => {
  const replies = [{ ok: false, error: 'filesystem_unsafe' }, ok(null)]
  const h = setup({ removeInstalledPlugin: () => Promise.resolve(replies.shift()) })
  h.install.requestRemove(plugin)
  assert.equal(h.install.keepData.value, true)
  await h.install.confirmRemove()
  assert.deepEqual(h.events, ['refresh'])
  assert.equal(h.install.pendingRemove.value?.id, 'alpha')
  h.install.keepData.value = false
  await h.install.confirmRemove()
  assert.deepEqual(h.fake.callsOf('removeInstalledPlugin').map(call => call.args), [['alpha', true], ['alpha', false]])
  assert.equal(h.install.pendingRemove.value, null)
  h.unmount()
})

test('removal is not sent while that plugin is busy', async () => {
  const h = setup()
  h.busy.setBusy(pluginScope('alpha'), true)
  h.install.requestRemove(plugin)
  await h.install.confirmRemove()
  assert.equal(h.fake.callsOf('removeInstalledPlugin').length, 0)
  h.unmount()
})
