import type { ProjectRoutingStore } from '../project-routing.ts'
import { isValidPetId } from '#shared/utils/pet-id.ts'
import type { PathPicker } from './path-picker.ts'
import type { IpcGroupHandlers } from './register.ts'
import { isProjectId } from '#shared/types/id-patterns.ts'
import { isRecord } from '#shared/utils/value-guards.ts'

export interface ProjectPetsIpcDependencies {
  getStore(): ProjectRoutingStore | null
  availablePetIds(): Set<string> | Promise<Set<string>>
  paths: PathPicker
  chooseProjectPetTitle(): string
  chooseProjectPetHelp(): string
  logError(message: string, error: unknown): void
}

export function createProjectPetsIpc(deps: ProjectPetsIpcDependencies): IpcGroupHandlers<'projectPets'> {
  return {
    listProjectPets: async () => {
      try {
        return deps.getStore()?.listProjects(await deps.availablePetIds()) ?? []
      } catch (error) {
        deps.logError('Project pet list failed', error)
        return []
      }
    },

    getProjectPetsEnabled: () => {
      return deps.getStore()?.isEnabled() ?? false
    },

    setProjectPetsEnabled: (_context, value) => {
      const store = deps.getStore()
      if (!store) return false
      try {
        store.setEnabled(value === true)
        return store.isEnabled()
      } catch (error) {
        deps.logError('Project pet enable toggle failed', error)
        return store.isEnabled()
      }
    },

    pickProjectPet: async () => {
      const store = deps.getStore()
      if (!store) return { ok: false, error: 'unavailable' }
      const picked = await deps.paths.open({
        title: deps.chooseProjectPetTitle(),
        message: deps.chooseProjectPetHelp(),
        properties: ['openDirectory', 'createDirectory'],
      })
      if (picked.status !== 'picked') return { ok: false, error: picked.status === 'cancelled' ? 'cancelled' : 'unavailable' }

      try {
        const project = store.registerPath(picked.path, Date.now(), await deps.availablePetIds())
        return project ? { ok: true, project } : { ok: false, error: 'invalid_project' }
      } catch (error) {
        deps.logError('Project pet registration failed', error)
        return { ok: false, error: 'unavailable' }
      }
    },

    setProjectPetBinding: async (_context, payload) => {
      const store = deps.getStore()
      if (!store || !isRecord(payload)) {
        return { ok: false, error: 'unavailable' }
      }
      const projectId = typeof payload.projectId === 'string' ? payload.projectId : ''
      const petId = payload.petId === null ? null : typeof payload.petId === 'string' ? payload.petId : undefined
      if (!isProjectId(projectId)) return { ok: false, error: 'invalid_project' }
      if (petId === undefined) return { ok: false, error: 'invalid_pet' }
      const available = await deps.availablePetIds()
      if (petId !== null && (!isValidPetId(petId, 128) || !available.has(petId))) {
        return { ok: false, error: 'invalid_pet' }
      }
      try {
        const project = store.setBinding(projectId, petId, available)
        return project ? { ok: true, project } : { ok: false, error: 'not_found' }
      } catch (error) {
        deps.logError('Project pet binding failed', error)
        return { ok: false, error: 'unavailable' }
      }
    },

    archiveProjectPet: (_context, projectId) => {
      const store = deps.getStore()
      if (!store) return { ok: false, error: 'unavailable' }
      if (!isProjectId(projectId)) {
        return { ok: false, error: 'invalid_project' }
      }
      try {
        return store.archiveProject(projectId) ? { ok: true } : { ok: false, error: 'not_found' }
      } catch (error) {
        deps.logError('Project pet archive failed', error)
        return { ok: false, error: 'unavailable' }
      }
    },
  }
}
