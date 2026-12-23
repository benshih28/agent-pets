import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { computed, ref } from 'vue'
import type { PluginPanelSnapshot, PluginPreferences } from '#shared/types/plugin.ts'
import { DEFAULT_PLUGIN_CATALOG_URL } from '#shared/types/plugin-catalog.ts'
import { DEFAULT_PLUGIN_PREFERENCES } from '../electron/plugin-preferences.ts'
import { installBackend } from '../src/backend.ts'
import { createBusyScopes, createPluginActionRunner, pluginScope } from '../src/composables/plugin/panel-deps.ts'
import { createSerialQueue } from '../src/composables/plugin/plugin-state-sync.ts'
import type { PluginNotifyInput } from '../src/composables/plugin/usePluginNotify.ts'
import { usePluginPreferences } from '../src/composables/plugin/usePluginPreferences.ts'
import { flush, mountComposable, useFakeBackend } from './support/composable-mount.mts'
import type { ApiOverrides } from './support/fake-electron-api.mts'

afterEach(() => installBackend(undefined))

const instance = (patch: Partial<PluginPreferences['plugins'][string]> = {}) => (
  { enabled: true, muted: false, rateLimitPer10Min: 5, targetPetId: null, grantedHosts: ['a.example', 'b.example'], ...patch }
)
const preferences = (patch: Partial<PluginPreferences> = {}): PluginPreferences => structuredClone({
  ...DEFAULT_PLUGIN_PREFERENCES, pluginsEnabled: true, catalogUrl: 'https://old.example/index.json', plugins: { alpha: instance(), beta: instance({ enabled: false }) }, ...patch,
})
const ok = <T,>(value: T) => ({ ok: true as const, value })

function setup(api: ApiOverrides = {}, initial: Partial<PluginPreferences> = {}) {
  const prefs = preferences(initial)
  const snapshot = ref<PluginPanelSnapshot | null>({
    preferences: prefs,
    plugins: Object.entries(prefs.plugins).map(([id, preference]) => ({ id, preference: structuredClone(preference) }) as PluginPanelSnapshot['plugins'][number]),
  })
  const fake = useFakeBackend({
    setPluginGlobalPreferences: (patch: never) => Promise.resolve(ok(preferences(patch))),
    setPluginInstancePreferences: (id: never, patch: never) => Promise.resolve(ok(preferences({ plugins: { [id as string]: instance(patch) } }))),
    ...api,
  })
  const errors: string[] = []
  const notices: PluginNotifyInput[] = []
  let resets = 0
  let refreshes = 0
  const busy = createBusyScopes()
  const setError = (code: string) => { errors.push(code) }
  const { result, unmount } = mountComposable(() => usePluginPreferences({
    snapshot,
    plugins: computed(() => snapshot.value?.plugins ?? []),
    enabledGlobally: computed(() => snapshot.value?.preferences.pluginsEnabled === true),
    busy,
    enqueueSerial: createSerialQueue(),
    feedback: { setError },
    runPluginAction: createPluginActionRunner(busy.setBusy, setError),
    notify: input => notices.push(input),
    resetCatalog: () => { resets += 1 },
    refreshPanel: async () => { refreshes += 1 },
  }))
  const of = (id: string) => snapshot.value!.plugins.find(plugin => plugin.id === id)!
  return { prefs: result, unmount, fake, errors, notices, busy, snapshot, of, resets: () => resets, refreshes: () => refreshes }
}

test('a plugin preference shows at once and is rolled back when the main process refuses it', async () => {
  let answer!: (value: unknown) => void
  const h = setup({ setPluginInstancePreferences: () => new Promise(resolve => { answer = resolve }) })
  const pending = h.prefs.updatePluginPreference('alpha', { muted: true })
  assert.equal(h.of('alpha').preference.muted, true)
  assert.equal(h.busy.pluginBusy('alpha'), true)
  await flush()
  answer({ ok: false, error: 'invalid_request' })
  await pending
  assert.equal(h.of('alpha').preference.muted, false)
  assert.equal(h.snapshot.value!.preferences.plugins.alpha.muted, false)
  assert.deepEqual(h.errors, ['invalid_request'])
  assert.equal(h.busy.isBusy(pluginScope('alpha')), false)
  h.unmount()
})

test('consecutive changes to one plugin are sent in order, none dropped', async () => {
  const answers: Array<(value: unknown) => void> = []
  const h = setup({ setPluginInstancePreferences: () => new Promise(resolve => answers.push(resolve)) })
  const first = h.prefs.updatePluginPreference('alpha', { muted: true })
  const second = h.prefs.updatePluginPreference('alpha', { muted: false })
  await flush()
  assert.equal(h.fake.callsOf('setPluginInstancePreferences').length, 1)
  answers[0](ok(preferences()))
  await flush()
  assert.equal(h.fake.callsOf('setPluginInstancePreferences').length, 2)
  assert.equal(h.busy.pluginBusy('alpha'), true)
  answers[1](ok(preferences()))
  await Promise.all([first, second])
  assert.equal(h.busy.pluginBusy('alpha'), false)
  h.unmount()
})

test('only enabling or disabling a plugin reloads the panel', async () => {
  const h = setup()
  await h.prefs.updatePluginPreference('alpha', { muted: true })
  assert.equal(h.refreshes(), 0)
  await h.prefs.updatePluginPreference('alpha', { enabled: false })
  assert.equal(h.refreshes(), 1)
  h.unmount()
})

test('turning plugins off says how many stopped and offers to turn them back on', async () => {
  const h = setup()
  await h.prefs.updateGlobalPreferences({ pluginsEnabled: false })
  assert.equal(h.notices.length, 1)
  assert.match(h.notices[0].text, /1/)
  h.notices[0].action!.run()
  await flush()
  assert.equal(h.snapshot.value!.preferences.pluginsEnabled, true)
  await h.prefs.updateGlobalPreferences({ pluginsEnabled: true })
  assert.equal(h.notices.length, 1)
  assert.equal(h.resets(), 0)
  h.unmount()
})

test('the catalog is forgotten only when its source changes', async () => {
  const h = setup()
  await h.prefs.updateGlobalPreferences({ catalogUrl: 'https://old.example/index.json' })
  assert.equal(h.resets(), 0)
  h.prefs.catalogUrlDraft.value = 'https://new.example/index.json'
  await h.prefs.saveCatalogUrl()
  assert.equal(h.resets(), 1)
  await h.prefs.restoreCatalogUrl()
  assert.equal(h.prefs.catalogUrlDraft.value, DEFAULT_PLUGIN_CATALOG_URL)
  assert.equal(h.resets(), 2)
  await h.prefs.updateGlobalPreferences({ onlineCatalogEnabled: false })
  assert.equal(h.resets(), 3)
  h.unmount()
})

test('a resource limit out of range is refused here; byte fields are typed in KB', async () => {
  const h = setup()
  for (const raw of ['0', '51', '1.5', 'x']) h.prefs.updateResourceLimit('maxEnabledPlugins', raw)
  await flush()
  assert.equal(h.fake.callsOf('setPluginGlobalPreferences').length, 0)
  assert.equal(h.notices.length, 4)
  h.prefs.updateResourceLimit('storageBytesPerPlugin', '64')
  await flush()
  assert.deepEqual(h.fake.callsOf('setPluginGlobalPreferences')[0].args[0], { resources: { storageBytesPerPlugin: 64 * 1024 } })
  h.unmount()
})

test('revoking a host offers to undo only when the revocation took effect', async () => {
  const h = setup()
  await h.prefs.revokeGrantedHost(h.of('alpha'), 'a.example')
  assert.deepEqual(h.fake.callsOf('setPluginInstancePreferences')[0].args[1], { grantedHosts: ['b.example'] })
  assert.equal(h.notices.length, 1)
  h.notices[0].action!.run()
  await flush()
  assert.deepEqual(h.fake.callsOf('setPluginInstancePreferences')[1].args[1], { grantedHosts: ['a.example', 'b.example'] })
  h.unmount()

  const refused = setup({ setPluginInstancePreferences: () => Promise.resolve({ ok: false, error: 'invalid_request' }) })
  await refused.prefs.revokeGrantedHost(refused.of('alpha'), 'a.example')
  assert.equal(refused.notices.length, 0)
  refused.unmount()
})

test('enabling a plugin while plugins are off turns them on first', async () => {
  const h = setup({}, { pluginsEnabled: false })
  await h.prefs.enableInstalledPlugin('beta')
  assert.deepEqual(h.fake.calls.map(call => call.name), ['setPluginGlobalPreferences', 'setPluginInstancePreferences'])
  assert.deepEqual(h.fake.calls[1].args, ['beta', { enabled: true }])
  h.unmount()
})
