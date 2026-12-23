import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createAgentStoreHarness } from './support/agent-store-harness.mts'

const list = [
  { id: 'aang-airbender', displayName: 'Aang', folder: 'a', builtIn: true },
  { id: 'mine', displayName: 'Mine', folder: 'mine', builtIn: false },
]

async function openWithMine(t: TestContext, api: Record<string, () => Promise<unknown>>) {
  const harness = createAgentStoreHarness({ api: { loadPets: () => Promise.resolve(structuredClone(list)), ...api } })
  t.after(harness.dispose)
  const { store } = harness
  await store.loadPets()
  store.setPet('mine')
  store.setFamilyPet('codex', 'mine')
  return harness
}

test('a failed delete keeps the pet, the selection and the family binding', async t => {
  const harness = await openWithMine(t, { removeCustomPet: () => Promise.resolve({ ok: false, error: 'failed' }) })
  const { store } = harness
  const result = await store.removePet('mine')
  assert.deepEqual(result, { ok: false, error: 'failed' })
  assert.deepEqual(store.pets.map(pet => pet.id), ['aang-airbender', 'mine'])
  assert.equal(store.selectedPet, 'mine')
  assert.equal(store.familyPetIds.codex, 'mine')
  assert.equal(harness.calls.filter(call => call.name === 'listProjectPets').length, 0)
})

test('a successful delete removes the pet and resets its bindings', async t => {
  const harness = await openWithMine(t, { removeCustomPet: () => Promise.resolve({ ok: true, value: true }) })
  const { store } = harness
  assert.equal((await store.removePet('mine')).ok, true)
  assert.deepEqual(store.pets.map(pet => pet.id), ['aang-airbender'])
  assert.equal(store.selectedPet, 'aang-airbender')
  assert.equal(store.familyPetIds.codex, undefined)
})

test('a failed rename is reported and keeps the old name', async t => {
  const harness = await openWithMine(t, { renameCustomPet: () => Promise.resolve({ ok: false, error: 'failed' }) })
  const { store } = harness
  assert.deepEqual(await store.renamePet('mine', 'New'), { ok: false, error: 'failed' })
  assert.equal(store.pets.find(pet => pet.id === 'mine')?.displayName, 'Mine')
})
