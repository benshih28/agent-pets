import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { createAgentStoreHarness, type AgentStoreHarness } from './support/agent-store-harness.mts'
import type { AgentStatusEvent } from '#shared/types/agent.ts'
import type { PermissionNotice } from '#shared/types/capabilities.ts'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import { UNREAD_AWAY_MS } from '../src/utils/pet-toast.ts'

let harness: AgentStoreHarness | null = null

function open(options: Parameters<typeof createAgentStoreHarness>[0] = {}): AgentStoreHarness {
  harness = createAgentStoreHarness(options)
  return harness
}

afterEach(() => {
  harness?.dispose()
  harness = null
})

function event(sessionId: string, state: AgentStatusEvent['state'], extra: Partial<AgentStatusEvent> = {}): AgentStatusEvent {
  return { source: 'claude', sessionId, state, timestamp: Date.now(), ...extra }
}

const mainPreferences = (completionMarkersEnabled: boolean) => ({
  completionMarkersEnabled,
  soundEnabled: false,
  dndEnabled: false,
  presentationMcpEnabled: true,
  locale: 'zh-TW',
  visibilityCapabilities: { captureExclusion: { supported: false, mode: 'unsupported' }, fullscreenAutoHide: { supported: false, mode: 'unsupported' } },
}) as DesktopPreferences

const notice: PermissionNotice = { responseMode: 'external_only' }
const pet = (id: string) => ({ id, displayName: id, folder: id, builtIn: false })

test('a dismissed permission notice comes back after the session finished and asks again', () => {
  const { store, tick } = open()
  store.handleEvent(event('s', 'waiting-permission', { permissionNotice: notice }))
  store.dismissPermissionNotice()
  tick(1_000)
  store.handleEvent(event('s', 'success'))
  tick(1_000)
  store.handleEvent(event('s', 'waiting-permission', { permissionNotice: notice }))
  assert.equal(store.permissionNotice?.items.length, 1)
})

test('a removed session does not leave its dismissal behind', () => {
  const { store } = open()
  store.handleEvent(event('s', 'waiting-permission', { permissionNotice: notice }))
  store.dismissPermissionNotice()
  store.removeSession('claude:s')
  store.handleEvent(event('s', 'waiting-permission', { permissionNotice: notice }))
  assert.equal(store.permissionNotice?.items.length, 1)
})

test('a status line never names a routed pet that is not installed', () => {
  const { store } = open()
  store.pets = [pet('mine')]
  store.selectedPet = 'mine'
  store.handleEvent(event('s', 'thinking', { routedPetId: 'gone' }))
  assert.equal(store.familyLines[0].petId, 'mine')
  assert.equal(store.activePetId, 'mine')
})

test('removing a routed plugin pet keeps the pet the user chose', async () => {
  const { store, storage } = open({ api: { loadPets: () => Promise.resolve([pet('mine')]) } })
  store.pets = [pet('mine'), pet('plugin:alpha:cat')]
  store.setPet('mine')
  store.handleEvent(event('s', 'thinking', { routedPetId: 'plugin:alpha:cat' }))
  await store.handlePluginSkinsChanged(['plugin:alpha:cat'])
  assert.equal(store.selectedPet, 'mine')
  assert.equal(storage.getItem('agent-pet-id'), 'mine')
})

test('the offline event of an integration test removes its session instead of listing it', () => {
  const { store } = open()
  store.handleEvent(event('t', 'thinking', { originalEvent: 'AgentPetsIntegrationTest' }))
  assert.equal(store.sessionList.length, 1)
  store.handleEvent(event('t', 'offline', { originalEvent: 'AgentPetsIntegrationTest' }))
  assert.equal(store.sessionList.length, 0)
})

test('a session evicted by the size bound takes its waiting reminder with it', () => {
  const { store, liveTimers } = open()
  store.handleEvent(event('old', 'waiting-input', { timestamp: 1 }))
  assert.equal(liveTimers(), 1)
  for (let index = 0; index < 200; index += 1) store.handleEvent(event(`s${index}`, 'idle'))
  assert.equal(store.sessionByKey('claude:old'), undefined)
  assert.equal(liveTimers(), 0)
})

test('turning completion markers off clears the unread count, from the setter or from main', () => {
  const { store, tick } = open()
  store.applyDesktopPreferences(mainPreferences(true))
  const finishWhileAway = () => {
    tick(UNREAD_AWAY_MS)
    store.handleEvent(event(`u${Date.now()}`, 'success'))
    assert.equal(store.unreadResults.count, 1)
  }
  finishWhileAway()
  store.setCompletionMarkersEnabled(false)
  assert.equal(store.unreadResults.count, 0)
  store.applyDesktopPreferences(mainPreferences(true))
  finishWhileAway()
  store.applyDesktopPreferences(mainPreferences(false))
  assert.equal(store.completionMarkersEnabled, false)
  assert.equal(store.unreadResults.count, 0)
})

test('a skin reported as removed keeps its choice when it is back, or when the user already chose another pet', async () => {
  const cat = 'plugin:alpha:cat'
  let listed = [pet('mine'), pet(cat)]
  const listing = Promise.withResolvers<void>()
  const { store, storage } = open({ api: { loadPets: async () => { await listing.promise; return listed } } })
  store.pets = listed
  store.setPet(cat)
  store.setFamilyPet('claude', cat)
  listing.resolve()
  await store.handlePluginSkinsChanged([cat])
  assert.deepEqual([store.selectedPet, store.familyPetIds.claude], [cat, cat])

  listed = [pet('mine')]
  const change = store.handlePluginSkinsChanged([cat])
  store.setPet('mine')
  await change
  assert.equal(storage.getItem('agent-pet-id'), 'mine')
  assert.equal(store.familyPetIds.claude, store.defaultPetId)
})
