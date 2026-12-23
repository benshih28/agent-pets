import { createPathPicker } from '../electron/ipc/path-picker.ts'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { createPetAssetIpc, type PetAssetIpcDependencies } from '../electron/ipc/pet-assets.ts'
import { t as translate } from '../electron/i18n.ts'
import { invalid } from './support/invalid.mts'
import type { IpcContext } from '../electron/ipc/register.ts'
import { fakeBrowserWindow } from './support/fake-electron.mts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { ipcWindows, trustedIpcEvent } from './support/ipc-harness.mts'

test('pet asset IPC uses injected paths, archive helpers, and renderer sender checks', async () => {
  const { ipcMain, handlers } = createFakeIpcMain()
  const createdDirectories: string[] = []
  const writtenFiles: Array<{ path: string; contents: string }> = []
  const removedDirectories: string[] = []
  const panelWindow = fakeBrowserWindow({ isDestroyed: () => false })
  const commits: unknown[] = []
  const cancels: unknown[] = []
  const fakeFs = {
    lstat: async (path: string) => ({
      isFile: () => !path.endsWith(join('custom', 'safe-pet')),
      isDirectory: () => path.endsWith(join('custom', 'safe-pet')),
      isSymbolicLink: () => false,
      size: 10,
    }),
    readFile: async () => '{"id":"safe-pet"}',
    writeFile: async () => undefined,
    rm: async (path: string) => { removedDirectories.push(path) },
  }
  const deps: PetAssetIpcDependencies = {
    paths: createPathPicker({
      isOpen: () => false,
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showSaveDialog: async () => ({ canceled: true, filePath: '' }),
    }, () => panelWindow),
    customPetsRoot: () => 'test-pets-root',
    ensureDir: path => { createdDirectories.push(path) },
    writeFileEnsured: (path, contents) => { writtenFiles.push({ path, contents: typeof contents === 'string' ? contents : Buffer.from(contents).toString() }) },
    petImport: {
      stage: async () => { throw new Error('not staged in this test') },
      commit: async (token, decision, expectedState) => {
        commits.push({ token, decision, expectedState })
        return { ok: true, id: 'safe-pet', displayName: 'Sample' }
      },
      cancel: async token => { cancels.push(token); return true },
    },
    // Stats 與 fs/promises 的多載簽章太大，這裡只實作 IPC 層實際呼叫的成員與欄位。
    fs: fakeFs as unknown as PetAssetIpcDependencies['fs'],
  }

  registerIpc(ipcMain, ipcWindows, { petAssets: createPetAssetIpc(deps) })
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)?.(trustedIpcEvent(channel), ...args)
  assert.deepEqual([...handlers.keys()], [
    IPC.petAssets.addCustomPet.channel,
    IPC.petAssets.renameCustomPet.channel,
    IPC.petAssets.removeCustomPet.channel,
    IPC.petAssets.getCustomPetSprite.channel,
    IPC.petAssets.prepareImportPetZip.channel,
    IPC.petAssets.commitImportPetZip.channel,
    IPC.petAssets.cancelImportPetZip.channel,
    IPC.petAssets.importPetSprite.channel,
  ])

  assert.equal(await invoke(IPC.petAssets.addCustomPet.channel, { id: '../escape' }), false)
  assert.equal(await invoke(IPC.petAssets.addCustomPet.channel, { id: 'safe-pet', displayName: 'Sample' }), true)
  assert.deepEqual(createdDirectories, [resolve('test-pets-root', 'custom', 'safe-pet')])
  assert.deepEqual(writtenFiles, [{
    path: resolve('test-pets-root', 'custom', 'safe-pet', 'pet.json'),
    contents: JSON.stringify({
      id: 'safe-pet',
      displayName: 'Sample',
      description: translate('customPet'),
      spritesheetPath: 'spritesheet.webp',
      spriteVersionNumber: 2,
      kind: 'person',
    }, null, 2),
  }])
  assert.equal(await invoke(IPC.petAssets.getCustomPetSprite.channel, 'safe-pet'), 'agent-pets://custom/safe-pet/spritesheet.webp')
  assert.deepEqual(await invoke(IPC.petAssets.removeCustomPet.channel, 'safe-pet'), { ok: true, value: true })
  assert.deepEqual(removedDirectories, [resolve('test-pets-root', 'custom', 'safe-pet')])
  assert.deepEqual(await invoke(IPC.petAssets.prepareImportPetZip.channel), { ok: false, error: 'cancelled' })
  const token = 'a'.repeat(32)
  assert.equal((await invoke(IPC.petAssets.commitImportPetZip.channel, '../x', 'install', 's') as { ok: boolean }).ok, false)
  assert.equal(await invoke(IPC.petAssets.cancelImportPetZip.channel, { token }), false)
  assert.deepEqual(commits, [])
  assert.deepEqual(await invoke(IPC.petAssets.commitImportPetZip.channel, token, 'install', 'state'), { ok: true, id: 'safe-pet', displayName: 'Sample' })
  assert.deepEqual(commits, [{ token, decision: 'install', expectedState: 'state' }])
  assert.equal(await invoke(IPC.petAssets.cancelImportPetZip.channel, token), true)
  assert.deepEqual(cancels, [token])
})

function assetHandlers(overrides: {
  picked?: string
  dialogOpen?: boolean
  size?: number
  contents?: Buffer
  lstatError?: string
  rmError?: boolean
}) {
  const panelWindow = fakeBrowserWindow({ isDestroyed: () => false })
  const fs = {
    lstat: async () => {
      if (overrides.lstatError) throw Object.assign(new Error('lstat'), { code: overrides.lstatError })
      return { isFile: () => true, isDirectory: () => true, isSymbolicLink: () => false, size: overrides.size ?? 4 }
    },
    readFile: async () => overrides.contents ?? Buffer.from('nope'),
    writeFile: async () => undefined,
    rm: async () => { if (overrides.rmError) throw new Error('busy') },
  }
  return createPetAssetIpc({
    paths: createPathPicker({
      isOpen: () => overrides.dialogOpen ?? false,
      showOpenDialog: async () => ({ canceled: !overrides.picked, filePaths: overrides.picked ? [overrides.picked] : [] }),
      showSaveDialog: async () => ({ canceled: true, filePath: '' }),
    }, () => panelWindow),
    customPetsRoot: () => 'test-pets-root',
    ensureDir: () => { throw new Error('rejected assets must not be written') },
    writeFileEnsured: () => { throw new Error('rejected assets must not be written') },
    petImport: {
      stage: async () => { throw new Error('unused') },
      commit: async () => { throw new Error('unused') },
      cancel: async () => false,
    },
    // 只實作 IPC 層實際呼叫的成員。
    fs: fs as unknown as PetAssetIpcDependencies['fs'],
  })
}

test('a rejected sprite import names the reason', async () => {
  const context = invalid<IpcContext>({})
  const run = (overrides: Parameters<typeof assetHandlers>[0]) => assetHandlers(overrides).importPetSprite(context, 'safe-pet', 'Sample')
  assert.deepEqual(await run({}), { ok: false, error: 'cancelled' })
  assert.deepEqual(await run({ picked: '/a.png', dialogOpen: true }), { ok: false, error: 'busy' })
  assert.deepEqual(await run({ picked: '/a.png', size: 21 * 1024 * 1024 }), { ok: false, error: 'too_large' })
  assert.deepEqual(await run({ picked: '/a.png' }), { ok: false, error: 'invalid_image' })
})

test('delete and rename report failures, and deleting an absent pet succeeds', async () => {
  const context = invalid<IpcContext>({})
  assert.deepEqual(await assetHandlers({ rmError: true }).removeCustomPet(context, 'safe-pet'), { ok: false, error: 'failed' })
  assert.deepEqual(await assetHandlers({ lstatError: 'ENOENT' }).removeCustomPet(context, 'safe-pet'), { ok: true, value: true })
  assert.deepEqual(await assetHandlers({ lstatError: 'EACCES' }).removeCustomPet(context, 'safe-pet'), { ok: false, error: 'failed' })
  assert.deepEqual(await assetHandlers({ lstatError: 'ENOENT' }).renameCustomPet(context, 'safe-pet', 'New'), { ok: false, error: 'failed' })
})
