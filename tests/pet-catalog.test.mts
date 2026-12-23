import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { DEFAULT_PET_ID } from '#shared/utils/pet-id.ts'
import { AVAILABLE_PET_IDS_CACHE_MS, createPetCatalog } from '../electron/main/pet-catalog.ts'
import { tempDirectory } from './support/temp-dir.mts'

function setup(t: TestContext) {
  const root = tempDirectory(t, 'pet-catalog-')
  const custom = join(root, 'custom')
  const addPet = (folder: string, json: string) => {
    mkdirSync(join(custom, folder), { recursive: true })
    writeFileSync(join(custom, folder, 'pet.json'), json)
  }
  writeFileSync(join(root, 'pets.json'), JSON.stringify([{ id: 'cat' }, { id: 5 }, null]))
  addPet('fox', '{"id":"red-fox"}')
  addPet('owl', '{}')
  addPet('broken', '{')
  mkdirSync(join(custom, 'empty'))
  let clock = 0
  const catalog = createPetCatalog({
    builtinPetsFile: join(root, 'pets.json'),
    customPetsRoot: () => custom,
    pluginSkinPetIds: () => ['plugin-skin'],
    now: () => clock,
  })
  return { root, catalog, addPet, tick: (ms: number) => { clock += ms } }
}

test('available pets are the built-in, valid custom, plugin and default ones', async t => {
  const { catalog } = setup(t)
  assert.deepEqual([...await catalog.availableIds()].sort(), [...new Set(['cat', 'red-fox', 'owl', 'plugin-skin', DEFAULT_PET_ID])].sort())
})

test('the cached list is shared until it expires or is invalidated', async t => {
  const { catalog, addPet, tick } = setup(t)
  const [first, concurrent] = await Promise.all([catalog.availableIdsCached(), catalog.availableIdsCached()])
  assert.equal(first, concurrent)
  addPet('new', '{"id":"new"}')
  tick(AVAILABLE_PET_IDS_CACHE_MS - 1)
  assert.equal(await catalog.availableIdsCached(), first)
  tick(1)
  assert.equal((await catalog.availableIdsCached()).has('new'), true)
  addPet('newer', '{"id":"newer"}')
  catalog.invalidate()
  assert.equal((await catalog.availableIdsCached()).has('newer'), true)
})

test('a list that was invalidated while loading is not cached', async t => {
  const { catalog, addPet } = setup(t)
  const stale = catalog.availableIdsCached()
  catalog.invalidate()
  await stale
  addPet('late', '{"id":"late"}')
  assert.equal((await catalog.availableIdsCached()).has('late'), true)
})

test('missing files still leave the default pet', async t => {
  const { root } = setup(t)
  const catalog = createPetCatalog({ builtinPetsFile: join(root, 'none.json'), customPetsRoot: () => join(root, 'none'), pluginSkinPetIds: () => [] })
  assert.deepEqual([...await catalog.availableIds()], [DEFAULT_PET_ID])
})
