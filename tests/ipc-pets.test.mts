import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test, { type TestContext } from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { loadPets, createPetsIpc, type PetLoadItem, type PetsIpcDependencies } from '../electron/ipc/pets.ts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { tempDirectory } from './support/temp-dir.mts'
import { fakeIpcSource, ipcEvent, ipcWindows } from './support/ipc-harness.mts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

function makeDeps(t: TestContext): { deps: PetsIpcDependencies; pluginRoot: string } {
  const root = tempDirectory(t, 'ipc-pets-')
  const write = (file: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  const builtin = path.join(root, 'pets.json')
  const deploy = path.join(root, 'deploy')
  const pluginRoot = path.join(root, 'plugin-root')
  write(builtin, JSON.stringify([{ id: 'built-in', displayName: 'Built in' }]))
  write(path.join(deploy, 'custom', 'custom-one', 'pet.json'), JSON.stringify({ id: 'custom-one', displayName: 'Custom one' }))
  // 清掉不允許的字元後是空字串，這個資料夾必須略過。
  write(path.join(deploy, 'custom', '!!!', 'pet.json'), JSON.stringify({ id: 'escape' }))
  write(path.join(pluginRoot, 'skins', 'blue cat.png'), PNG)
  const contexts = new Map([
    ['skin-plugin', {
      enabled: true,
      manifest: {
        name: { 'zh-TW': '插件', 'en-US': 'Plugin' },
        contributes: {
          skins: [{
            id: 'blue-cat',
            displayName: { 'zh-TW': '藍貓', 'en-US': 'Blue Cat' },
            spritesheet: 'skins/blue cat.png',
            kind: 'animal' as const,
          }],
        },
      },
    }],
  ])
  const deps: PetsIpcDependencies = {
    builtinPetsPath: () => builtin,
    customPetsPath: () => deploy,
    pluginsEnabled: () => true,
    pluginContexts: () => contexts,
    enabledPluginRoot: pluginId => pluginId === 'skin-plugin' ? pluginRoot : null,
    locale: () => 'en-US',
    pluginRevision: () => '1.2.3',
  }
  return { deps, pluginRoot }
}

test('loadPets combines built-in, safe custom, and enabled plugin skins', async t => {
  const { deps } = makeDeps(t)
  const pets = await loadPets(deps)
  assert.deepEqual(pets.map(pet => pet.id), [
    'built-in',
    'custom-one',
    'plugin:skin-plugin:blue-cat',
  ])
  assert.deepEqual(pets[2]?.pluginSkin, {
    pluginId: 'skin-plugin',
    pluginName: 'Plugin',
    spriteUrl: 'agent-pets://plugin/skin-plugin/skins/blue%20cat.png',
    cacheKey: 'skin-plugin:1.2.3:skins/blue cat.png',
    kind: 'animal',
  })
})

test('loadPets skips plugin skins without a readable supported image or enabled root', async t => {
  const { deps, pluginRoot } = makeDeps(t)
  const ids = async (input: PetsIpcDependencies) => (await loadPets(input)).map(pet => pet.id)
  assert.deepEqual(await ids({ ...deps, enabledPluginRoot: () => null }), ['built-in', 'custom-one'])
  fs.writeFileSync(path.join(pluginRoot, 'skins', 'blue cat.png'), 'not an image')
  assert.deepEqual(await ids(deps), ['built-in', 'custom-one'])
  fs.rmSync(path.join(pluginRoot, 'skins', 'blue cat.png'))
  assert.deepEqual(await ids(deps), ['built-in', 'custom-one'])
})

test('pets IPC checks the trusted sender before reading pet data', async t => {
  const { deps } = makeDeps(t)
  let reads = 0
  const { ipcMain, handlers } = createFakeIpcMain()
  registerIpc(ipcMain, ipcWindows, { pets: createPetsIpc({
    ...deps, builtinPetsPath: () => { reads += 1; return deps.builtinPetsPath() },
  }) })
  assert.throws(() => handlers.get(IPC.pets.loadPets.channel)!(fakeIpcSource()), /Unauthorized/)
  assert.equal(reads, 0)
  const result = await handlers.get(IPC.pets.loadPets.channel)!(ipcEvent('pet')) as PetLoadItem[]
  assert.equal(reads, 1)
  assert.deepEqual(result.map(pet => pet.id), ['built-in', 'custom-one', 'plugin:skin-plugin:blue-cat'])
})
