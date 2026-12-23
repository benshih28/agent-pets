import type { ProjectPetBindingStatus, ProjectPetView } from '#shared/types/project-pet.ts'
import { isProjectId } from '#shared/types/id-patterns.ts'
import { petIdOr } from '../safe-values.ts'
import { safeDisplayName } from './identity.ts'

export interface ProjectRoute {
  petId?: string
  fallback: boolean
}

export interface ProjectRecord {
  projectId: unknown
  displayName: unknown
  lastSeenAt: number
  petId: unknown
}

// last_seen_at only needs to move often enough for the project list to feel current.
const TRACK_THROTTLE_MS = 30_000

export function shouldTrack(lastTrackedAt: number | undefined, seenAt: number): boolean {
  return lastTrackedAt === undefined || seenAt - lastTrackedAt >= TRACK_THROTTLE_MS
}

export function routeFor(boundPetId: unknown, availablePetIds: ReadonlySet<string>, defaultPetId: string): ProjectRoute {
  const petId = petIdOr(boundPetId, null)
  if (!petId) return { fallback: false }
  if (availablePetIds.has(petId)) return { petId, fallback: false }
  return { petId: defaultPetId, fallback: true }
}

export function projectView(record: ProjectRecord, availablePetIds: ReadonlySet<string>): ProjectPetView {
  const boundPetId = petIdOr(record.petId, null)
  const bindingStatus: ProjectPetBindingStatus = !boundPetId
    ? 'unbound'
    : availablePetIds.has(boundPetId) ? 'bound' : 'missing-pet'
  return {
    projectId: isProjectId(record.projectId) ? record.projectId : '',
    displayName: safeDisplayName(typeof record.displayName === 'string' ? record.displayName : 'Project'),
    bindingStatus,
    lastSeenAt: Math.max(0, record.lastSeenAt),
    ...(boundPetId ? { boundPetId } : {}),
  }
}
