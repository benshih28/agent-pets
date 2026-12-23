import { createPathPicker } from '../electron/ipc/path-picker.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { createProjectPetsIpc } from '../electron/ipc/project-pets.ts'
import type { ProjectRoutingStore } from '../electron/project-routing.ts'
import { fakeBrowserWindow } from './support/fake-electron.mts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { fakeService } from './support/fake-service.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { ipcEvent, ipcWindows, trustedIpcEvent } from './support/ipc-harness.mts'


test('project pets IPC delegates through injected store and dialog dependencies', async () => {
  const { ipcMain, handlers } = createFakeIpcMain()
  const records: string[] = []
  const panelWindow = fakeBrowserWindow({ isDestroyed: () => false })
  const project = { id: 'a'.repeat(32), name: 'sample' }
  let enabled = false
  const store = {
    listProjects: (ids: Set<string>) => { records.push(`list:${ids.size}`); return [project] },
    isEnabled: () => enabled,
    setEnabled: (value: boolean) => { enabled = value },
    registerPath: (path: string, _now: number, ids: Set<string>) => {
      records.push(`register:${path}:${ids.size}`)
      return project
    },
    setBinding: (projectId: string, petId: string | null, ids: Set<string>) => {
      records.push(`bind:${projectId}:${petId}:${ids.size}`)
      return project
    },
    archiveProject: (projectId: string) => projectId === project.id,
  }

  registerIpc(ipcMain, ipcWindows, { projectPets: createProjectPetsIpc({
    getStore: () => fakeService<ProjectRoutingStore>(store),
    availablePetIds: () => new Set(['sample-pet']),
    paths: createPathPicker({
      isOpen: () => false,
      showOpenDialog: async () => ({ canceled: false, filePaths: ['test-project'] }),
      showSaveDialog: async () => ({ canceled: true, filePath: '' }),
    }, () => panelWindow),
    chooseProjectPetTitle: () => 'Choose project',
    chooseProjectPetHelp: () => 'Choose a project folder',
    logError: () => undefined,
  }) })

  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)?.(trustedIpcEvent(channel), ...args)
  assert.deepEqual([...handlers.keys()], [
    IPC.projectPets.listProjectPets.channel,
    IPC.projectPets.getProjectPetsEnabled.channel,
    IPC.projectPets.setProjectPetsEnabled.channel,
    IPC.projectPets.pickProjectPet.channel,
    IPC.projectPets.setProjectPetBinding.channel,
    IPC.projectPets.archiveProjectPet.channel,
  ])
  assert.deepEqual(await invoke(IPC.projectPets.listProjectPets.channel), [project])
  assert.equal(await invoke(IPC.projectPets.getProjectPetsEnabled.channel), false)
  assert.equal(await invoke(IPC.projectPets.setProjectPetsEnabled.channel, true), true)
  assert.deepEqual(await invoke(IPC.projectPets.pickProjectPet.channel), { ok: true, project })
  assert.deepEqual(await invoke(IPC.projectPets.setProjectPetBinding.channel, { projectId: project.id, petId: 'sample-pet' }), { ok: true, project })
  assert.deepEqual(await invoke(IPC.projectPets.setProjectPetBinding.channel, { projectId: 'bad', petId: 'sample-pet' }), { ok: false, error: 'invalid_project' })
  assert.deepEqual(await invoke(IPC.projectPets.archiveProjectPet.channel, project.id), { ok: true })
  assert.deepEqual(records, [
    'list:1',
    'register:test-project:1',
    `bind:${project.id}:sample-pet:1`,
  ])
})

test('project pets picker fails closed when a dialog is already open', async () => {
  const { ipcMain, handlers } = createFakeIpcMain()
  let pickerCalls = 0
  const panelWindow = fakeBrowserWindow({ isDestroyed: () => false })
  registerIpc(ipcMain, ipcWindows, { projectPets: createProjectPetsIpc({
    getStore: () => fakeService<ProjectRoutingStore>({}),
    availablePetIds: () => new Set(),
    paths: createPathPicker({
      isOpen: () => true,
      showOpenDialog: async () => { pickerCalls += 1; return { canceled: true, filePaths: [] } },
      showSaveDialog: async () => ({ canceled: true, filePath: '' }),
    }, () => panelWindow),
    chooseProjectPetTitle: () => 'Choose project',
    chooseProjectPetHelp: () => 'Choose a project folder',
    logError: () => undefined,
  }) })
  const result = await handlers.get(IPC.projectPets.pickProjectPet.channel)?.(ipcEvent('panel'))
  assert.deepEqual(result, { ok: false, error: 'unavailable' })
  assert.equal(pickerCalls, 0)
})
