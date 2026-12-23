import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { PluginInstancePreferences } from '#shared/types/plugin.ts'
import { createPluginContexts } from '../electron/main/plugin-contexts.ts'
import type { PluginInventoryItem, PluginRegistryEntry } from '../electron/plugin-registry.ts'
import { pluginPreference, pluginPreferences, registryEntry, writePlugin } from './support/plugin-fixtures.mts'
import { tempDirectory } from './support/temp-dir.mts'

const SKIN = { id: 'red', displayName: { 'zh-TW': '紅', 'en-US': 'Red' }, spritesheet: 'red.png', kind: 'animal' }

function setup(t: TestContext) {
  const root = tempDirectory(t, 'plugin-contexts-')
  const state = { entries: [] as PluginRegistryEntry[], inventory: undefined as PluginInventoryItem[] | null | undefined, preferencesReadable: true, pluginsEnabled: true, plugins: {} as Record<string, PluginInstancePreferences>, maxEnabled: 5, ready: true, dnd: false }
  const reports: string[] = []
  const contexts = createPluginContexts({
    stores: () => (state.ready ? {
      registry: { read: () => (state.inventory === undefined ? state.entries : state.inventory) },
      preferences: {
        get: () => {
          if (!state.preferencesReadable) throw new Error('EBUSY')
          const base = pluginPreferences({ ...state.plugins }, { pluginsEnabled: state.pluginsEnabled })
          return { ...base, resources: { ...base.resources, maxEnabledPlugins: state.maxEnabled } }
        },
        getPlugin: () => pluginPreference({ enabled: false }),
      },
    } : null),
    codeRoot: entry => join(root, entry.id, entry.currentVersion),
    dndEnabled: () => state.dnd,
    isDevelopment: () => false,
    reportLimit: (id, source) => { reports.push(`${source}:${id}`) },
  })
  const install = (id: string, manifest: Record<string, unknown> = {}, preference: Partial<PluginInstancePreferences> = {}) => {
    writePlugin(root, id, manifest)
    state.entries.push(registryEntry(id))
    state.plugins[id] = pluginPreference(preference)
  }
  return { state, reports, contexts, install, root }
}

test('a plugin has a root only while it, and plugins as a whole, are enabled', async t => {
  const h = setup(t)
  h.install('demo-one')
  assert.equal(h.contexts.root('demo-one'), null, 'nothing is known before the first refresh')
  await h.contexts.refresh()
  assert.equal(h.contexts.root('demo-one'), join(h.root, 'demo-one', '1.0.0'))
  assert.equal(h.contexts.revision('demo-one'), '1.0.0:1')
  h.state.plugins['demo-one'] = pluginPreference({ enabled: false })
  await h.contexts.refresh()
  assert.equal(h.contexts.root('demo-one'), null)
  assert.equal(h.contexts.get('demo-one')?.enabled, false)
  h.state.plugins['demo-one'] = pluginPreference()
  h.state.pluginsEnabled = false
  await h.contexts.refresh()
  assert.equal(h.contexts.root('demo-one'), null)
  assert.deepEqual(h.contexts.hostDescriptors(), [])
})

test('entries without a preference, with a broken status, or with a foreign manifest are ignored', async t => {
  const h = setup(t)
  h.install('demo-one')
  h.install('demo-two')
  h.install('demo-three', { id: 'someone-else' })
  delete h.state.plugins['demo-one']
  h.state.entries[1] = registryEntry('demo-two', { status: 'disabled_crashed' })
  await h.contexts.refresh()
  assert.equal(h.contexts.all().size, 0)
})

test('overlapping refreshes finish in order, so the newest preferences win', async t => {
  const h = setup(t)
  h.install('demo-one')
  const first = h.contexts.refresh()
  h.state.plugins['demo-one'] = pluginPreference({ muted: true })
  const second = h.contexts.refresh()
  await Promise.all([first, second])
  assert.equal(h.contexts.get('demo-one')?.muted, true)
})

test('hosts start in enable order up to the limit, and each skipped plugin is reported once', async t => {
  const h = setup(t)
  h.install('demo-one')
  h.install('demo-two')
  h.state.maxEnabled = 1
  h.contexts.markEnabled('demo-two')
  h.contexts.markEnabled('demo-one')
  await h.contexts.refresh()
  assert.deepEqual(h.contexts.hostDescriptors().map(plugin => plugin.id), ['demo-two'])
  h.contexts.hostDescriptors()
  assert.deepEqual(h.reports, ['plugin.limit:demo-one'])
  h.state.maxEnabled = 5
  await h.contexts.refresh()
  h.contexts.hostDescriptors()
  h.state.maxEnabled = 1
  await h.contexts.refresh()
  h.contexts.hostDescriptors()
  assert.equal(h.reports.length, 2, 'a problem that came back is reported again')
})

test('do-not-disturb is read live, not as of the last refresh', async t => {
  const h = setup(t)
  h.install('demo-one')
  await h.contexts.refresh()
  h.state.dnd = true
  assert.equal(h.contexts.get('demo-one')?.dndEnabled, true)
})

test('losing a skin is reported once with its name, and regaining it clears the fallback', async t => {
  const h = setup(t)
  h.install('demo-one', { contributes: { skins: [SKIN] } })
  const added = await h.contexts.refresh()
  assert.deepEqual(added, { removedPetIds: [], catalogChanged: true })
  const [petId] = h.contexts.skinPetIds()
  assert.ok(petId)
  assert.deepEqual(await h.contexts.refresh(), { removedPetIds: [], catalogChanged: false })
  h.state.plugins['demo-one'] = pluginPreference({ enabled: false })
  assert.deepEqual(await h.contexts.refresh(), { removedPetIds: [petId], catalogChanged: true })
  assert.deepEqual(h.contexts.takeSkinFallbacks([petId, petId]).map(info => info.skinName['en-US']), ['Red'])
  assert.deepEqual(h.contexts.takeSkinFallbacks([petId]), [], 'each fallback is handed out once')
  h.state.plugins['demo-one'] = pluginPreference()
  await h.contexts.refresh()
  h.state.plugins['demo-one'] = pluginPreference({ enabled: false })
  await h.contexts.refresh()
  h.state.plugins['demo-one'] = pluginPreference()
  await h.contexts.refresh()
  assert.deepEqual(h.contexts.takeSkinFallbacks([petId]), [], 'a skin that came back has no fallback left')
})

test('updating a plugin that keeps the same skin file still announces the change', async t => {
  const h = setup(t)
  const contributes = { skins: [SKIN] }
  h.install('demo-one', { contributes })
  await h.contexts.refresh()
  mkdirSync(join(h.root, 'demo-one', '2.0.0'), { recursive: true })
  const manifest = JSON.parse(readFileSync(join(h.root, 'demo-one', '1.0.0', 'plugin.json'), 'utf8')) as object
  writeFileSync(join(h.root, 'demo-one', '2.0.0', 'plugin.json'), JSON.stringify({ ...manifest, version: '2.0.0' }))
  h.state.entries[0] = registryEntry('demo-one', { currentVersion: '2.0.0', installedAt: 2 })
  assert.deepEqual(await h.contexts.refresh(), { removedPetIds: [], catalogChanged: true })
  assert.deepEqual(await h.contexts.refresh(), { removedPetIds: [], catalogChanged: false })
})

test('reading host descriptors or tray commands changes neither the selection nor the enable order', async t => {
  const h = setup(t)
  h.install('demo-one')
  h.install('demo-two')
  h.state.maxEnabled = 1
  await h.contexts.refresh()
  assert.deepEqual(h.contexts.hostDescriptors().map(plugin => plugin.id), ['demo-one'])
  h.contexts.markDisabled('demo-one')
  h.contexts.hostDescriptors()
  h.contexts.trayCommands()
  assert.deepEqual(h.reports, ['plugin.limit:demo-two'])
  h.contexts.markEnabled('demo-two')
  h.contexts.markEnabled('demo-one')
  await h.contexts.refresh()
  assert.deepEqual(h.contexts.hostDescriptors().map(plugin => plugin.id), ['demo-two'])
})

test('without plugin services the snapshot is unavailable, and clear forgets everything', async t => {
  const h = setup(t)
  h.install('demo-one')
  await h.contexts.refresh()
  const snapshot = await h.contexts.panelSnapshot()
  assert.ok(snapshot.ok && snapshot.value.plugins[0].manifest?.id === 'demo-one')
  h.contexts.clear()
  assert.equal(h.contexts.all().size, 0)
  assert.equal(h.contexts.preferences(), null)
  h.state.ready = false
  assert.deepEqual(await h.contexts.panelSnapshot(), { ok: false, error: 'plugin_service_unavailable' })
})

test('a worker is told exactly the data topics its manifest declares', async t => {
  const h = setup(t)
  h.install('demo-one', { permissions: { turns: true, usage: true, storage: true } })
  h.install('demo-two')
  await h.contexts.refresh()
  assert.deepEqual(h.contexts.hostDescriptors().map(({ id, dataTopics }) => [id, dataTopics]), [['demo-one', ['usage', 'turns']], ['demo-two', []]])
})

test('an unreadable registry keeps the last known plugins; one unreadable record stops only that plugin, but no chosen skin is lost', async t => {
  const h = setup(t)
  h.install('demo-one', { contributes: { skins: [SKIN] } })
  h.install('demo-two', { contributes: { skins: [SKIN] } })
  await h.contexts.refresh()
  const pets = [...h.contexts.skinPetIds()]
  const { entries } = h.state
  for (const unreadable of [null, [entries[0], { id: 'demo-two', status: 'unreadable' as const }]]) {
    h.state.inventory = unreadable
    assert.deepEqual(await h.contexts.refresh(), { removedPetIds: [], catalogChanged: false })
    assert.deepEqual([...h.contexts.skinPetIds()].sort(), pets.toSorted())
    assert.ok(h.contexts.root('demo-one'))
    assert.equal(h.contexts.root('demo-two') === null, unreadable !== null)
    assert.equal(h.contexts.hostDescriptors().length, unreadable === null ? 2 : 1)
    const snapshot = await h.contexts.panelSnapshot()
    assert.deepEqual(snapshot.ok && snapshot.value.plugins.map(item => [item.id, item.status === 'unreadable']), [['demo-one', false], ['demo-two', unreadable !== null]])
  }
  h.state.inventory = [entries[0]]
  assert.deepEqual((await h.contexts.refresh()).removedPetIds, [pets[1]], 'a complete list without the plugin does remove it')
})

test('preferences that cannot be read keep the last known plugins and skins', async t => {
  const h = setup(t)
  h.install('demo-one', { contributes: { skins: [SKIN] } })
  await h.contexts.refresh()
  h.state.preferencesReadable = false
  assert.deepEqual(await h.contexts.refresh(), { removedPetIds: [], catalogChanged: false })
  assert.equal(h.contexts.get('demo-one')?.enabled, true)
})

test('only a manifest that was read can withdraw a skin', async t => {
  const h = setup(t)
  h.install('demo-one', { contributes: { skins: [SKIN] } })
  await h.contexts.refresh()
  const [petId] = h.contexts.skinPetIds()
  const manifestOf = (version: string) => join(h.root, 'demo-one', version, 'plugin.json')
  rmSync(manifestOf('1.0.0'))
  assert.deepEqual(await h.contexts.refresh(), { removedPetIds: [], catalogChanged: false })
  assert.ok(h.contexts.root('demo-one'), 'the same installation still has the manifest read before')

  h.state.entries[0] = registryEntry('demo-one', { currentVersion: '2.0.0', installedAt: 2 })
  assert.deepEqual((await h.contexts.refresh()).removedPetIds, [])
  assert.deepEqual([...h.contexts.skinPetIds()], [petId])
  assert.equal(h.contexts.get('demo-one'), null, 'the new installation cannot run with the old manifest')

  writePlugin(h.root, 'demo-one')
  mkdirSync(join(h.root, 'demo-one', '2.0.0'))
  writeFileSync(manifestOf('2.0.0'), readFileSync(manifestOf('1.0.0')))
  assert.deepEqual((await h.contexts.refresh()).removedPetIds, [petId])
})

test('a refresh that started before a removal does not bring the plugin back', async t => {
  const h = setup(t)
  h.install('demo-one')
  await h.contexts.refresh()
  const refreshing = h.contexts.refresh()
  // 讓重新整理先讀完清單、停在等 manifest 的地方。
  await Promise.resolve()
  await Promise.resolve()
  h.state.entries = []
  h.contexts.retire('demo-one')
  assert.equal(h.contexts.get('demo-one'), null)
  await refreshing
  assert.equal(h.contexts.get('demo-one'), null)
})
