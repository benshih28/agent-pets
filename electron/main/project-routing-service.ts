import type { AgentStatusEvent } from '#shared/types/agent.ts'
import { asRecord } from '#shared/utils/value-guards.ts'
import type { ProjectRoutingStore } from '../project-routing.ts'

export interface ProjectRoutingServiceDeps {
  openStore(): ProjectRoutingStore
  availablePetIds(): Promise<ReadonlySet<string>>
}

/** 專案 → 寵物的對應；資料庫開不起來時事件照原樣通過。 */
export interface ProjectRoutingService {
  start(): void
  store(): ProjectRoutingStore | null
  route(input: unknown, event: AgentStatusEvent, receivedAt?: number): Promise<AgentStatusEvent>
  dispose(): void
}

export function createProjectRoutingService(deps: ProjectRoutingServiceDeps): ProjectRoutingService {
  let store: ProjectRoutingStore | null = null

  return {
    start: () => {
      if (store) return
      try {
        store = deps.openStore()
      } catch (error) {
        console.error('Project routing storage is unavailable', error)
      }
    },
    store: () => store,
    route: async (input, event, receivedAt) => {
      if (!store) return event
      try {
        const available = await deps.availablePetIds()
        const identity = store?.trackSeen(asRecord(input)?.project, receivedAt)
        if (!store || !identity) return event
        const route = store.route(identity.projectId, available)
        if (route.fallback) {
          console.warn(`Project pet binding for ${identity.displayName} is unavailable; using default pet.`)
        }
        return {
          ...event,
          project: identity.displayName,
          projectId: identity.projectId,
          ...(route.petId ? { routedPetId: route.petId } : {}),
        }
      } catch (error) {
        console.error('Project routing failed; preserving unbound event behavior', error)
        return event
      }
    },
    dispose: () => {
      store?.close()
      store = null
    },
  }
}
