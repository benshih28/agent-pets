import { lstatSync, realpathSync, statSync } from 'node:fs'
import type { ProjectPetView } from '#shared/types/project-pet.ts'
import { DEFAULT_PET_ID } from '#shared/utils/pet-id.ts'
import { isProjectId } from '#shared/types/id-patterns.ts'
import { ProjectIdentityResolver, rememberRecent, type ProjectFileSystem, type ProjectIdentity } from './project-routing/identity.ts'
import { projectView, routeFor, shouldTrack, type ProjectRoute } from './project-routing/rules.ts'
import { ProjectBindingTables } from './project-routing/store.ts'
import { petIdOr } from './safe-values.ts'
import { SqliteStore } from './storage/sqlite.ts'

export interface ProjectRoutingStoreOptions {
  now?: () => number
  defaultPetId?: string
}

const MAX_TRACKED_PROJECTS = 1000

const nodeFileSystem: ProjectFileSystem = {
  lstat: path => lstatSync(path),
  stat: path => statSync(path),
  realpath: path => realpathSync.native(path),
}

export class ProjectRoutingStore {
  private readonly database: SqliteStore
  private readonly tables: ProjectBindingTables
  private readonly identities: ProjectIdentityResolver
  private readonly now: () => number
  private readonly defaultPetId: string
  private enabled: boolean
  private readonly lastTrackedAt = new Map<string, number>()

  constructor(filePath: string, options: ProjectRoutingStoreOptions = {}) {
    this.database = new SqliteStore(filePath)
    this.tables = new ProjectBindingTables(this.database)
    this.now = options.now ?? Date.now
    this.defaultPetId = petIdOr(options.defaultPetId, DEFAULT_PET_ID)
    const { salt, enabled } = this.database.initialize(() => {
      this.database.migrate(this.tables.schemaSteps(), this.now)
      return this.tables.readSettings()
    })
    this.identities = new ProjectIdentityResolver(salt, nodeFileSystem)
    this.enabled = enabled
  }

  isEnabled(): boolean {
    return this.enabled
  }

  setEnabled(value: boolean): void {
    this.enabled = value
    this.tables.writeEnabled(value)
  }

  resolvePath(value: unknown): ProjectIdentity | null {
    return this.enabled ? this.identities.resolve(value) : null
  }

  registerPath(
    value: unknown,
    seenAt = this.now(),
    availablePetIds: ReadonlySet<string> = new Set<string>(),
  ): ProjectPetView | null {
    const identity = this.resolvePath(value)
    if (!identity || !Number.isSafeInteger(seenAt)) return null
    this.upsertProject(identity, seenAt)
    return this.getProject(identity.projectId, availablePetIds)
  }

  // Per-event alternative to registerPath: upserts only when not written recently. Event ingestion and
  // log scanning share this resolution so they can never disagree on a project's id.
  trackSeen(value: unknown, seenAt = this.now()): ProjectIdentity | null {
    const identity = this.resolvePath(value)
    if (!identity || !Number.isSafeInteger(seenAt)) return null
    if (shouldTrack(this.lastTrackedAt.get(identity.projectId), seenAt)) this.upsertProject(identity, seenAt)
    return identity
  }

  listProjects(availablePetIds: ReadonlySet<string>): ProjectPetView[] {
    return this.tables.listProjects().map(record => projectView(record, availablePetIds))
  }

  getProject(projectId: string, availablePetIds: ReadonlySet<string> = new Set<string>()): ProjectPetView | null {
    if (!isProjectId(projectId)) return null
    const record = this.tables.findProject(projectId)
    return record ? projectView(record, availablePetIds) : null
  }

  setBinding(projectId: string, petId: string | null, availablePetIds: ReadonlySet<string>): ProjectPetView | null {
    if (!isProjectId(projectId)) return null
    if (petId !== null && (!petIdOr(petId, null) || !availablePetIds.has(petId))) return null
    if (!this.getProject(projectId, availablePetIds)) return null
    this.tables.writeBinding(projectId, petId, this.now)
    return this.getProject(projectId, availablePetIds)
  }

  route(projectId: string | undefined, availablePetIds: ReadonlySet<string>): ProjectRoute {
    if (!isProjectId(projectId)) return { fallback: false }
    return routeFor(this.tables.boundPet(projectId), availablePetIds, this.defaultPetId)
  }

  archiveProject(projectId: string): boolean {
    if (!isProjectId(projectId)) return false
    return this.tables.archive(projectId, this.now())
  }

  close(): void {
    this.database.close()
  }

  private upsertProject(identity: ProjectIdentity, seenAt: number): void {
    this.tables.upsertProject(identity, seenAt)
    rememberRecent(this.lastTrackedAt, identity.projectId, seenAt, MAX_TRACKED_PROJECTS)
  }
}
