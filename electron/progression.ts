import { DAY_MS } from '#shared/utils/time.ts'
import { isIntegrationTestEvent, type AgentStatusEvent } from '#shared/types/agent.ts'
import { DEFAULT_PET_ID } from '#shared/utils/pet-id.ts'
import {
  progressionForTotalXp,
  type ProgressionEventResult,
  type ProgressionInsights,
  type ProgressionLedgerEntry,
  type ProgressionSnapshot,
} from '#shared/types/progression.ts'
import { localDateKey } from '#shared/utils/local-date.ts'
import { averageDailyXp, lastSevenLocalDates } from './progression/rules.ts'
import { ProgressionTables } from './progression/store.ts'
import { petIdOr } from './safe-values.ts'
import { type SqlitePragmaState, SqliteStore } from './storage/sqlite.ts'

export interface ProgressionStoreOptions {
  defaultPetId?: string
  now?: () => number
  localDate?: (timestamp: number) => string
}

const ACTIVITY_RETENTION_MS = 90 * DAY_MS

export class ProgressionStore {
  private readonly database: SqliteStore
  private readonly tables: ProgressionTables
  private readonly now: () => number
  private readonly localDate: (timestamp: number) => string
  private readonly defaultPetId: string
  private activePetId: string
  private readonly ensuredPets = new Set<string>()

  constructor(filePath: string, options: ProgressionStoreOptions = {}) {
    this.database = new SqliteStore(filePath, { relaxedSync: true })
    this.now = options.now ?? Date.now
    this.localDate = options.localDate ?? localDateKey
    this.tables = new ProgressionTables(this.database, { now: this.now, localDate: this.localDate })
    this.defaultPetId = petIdOr(options.defaultPetId, DEFAULT_PET_ID)
    this.activePetId = this.defaultPetId
    this.database.initialize(() => {
      this.database.migrate(this.tables.schemaSteps(), this.now)
      this.pruneStaleActivity()
      this.ensurePet(this.defaultPetId)
    })
  }

  setActivePet(petId: string): ProgressionSnapshot {
    this.activePetId = petIdOr(petId, this.defaultPetId)
    this.ensurePet(this.activePetId)
    return this.getSnapshot(this.activePetId)
  }

  // Awarded XP lives in the ledger (unique idempotency keys), so a resumed session restarts its counter but is never paid twice.
  pruneStaleActivity(maxAgeMs = ACTIVITY_RETENTION_MS, limit = 5000): number {
    return this.tables.pruneActivity(this.now() - maxAgeMs, Math.max(1, Math.floor(limit)))
  }

  getPragmaState(): SqlitePragmaState {
    return this.database.pragmas
  }

  getActivePetId(): string {
    return this.activePetId
  }

  getSnapshot(petId = this.activePetId): ProgressionSnapshot {
    const safePetId = petIdOr(petId, this.defaultPetId)
    this.ensurePet(safePetId)
    const row = this.tables.readProgress(safePetId)
    return progressionForTotalXp(
      row.petId,
      row.totalXp,
      row.currentStreak,
      row.longestStreak,
      row.lastActiveLocalDate,
      row.updatedAt,
    )
  }

  handleEvent(event: AgentStatusEvent, routedPetId?: string): ProgressionEventResult {
    const occurredAt = Number.isFinite(event.timestamp) ? event.timestamp : this.now()
    const petId = petIdOr(routedPetId ?? event.routedPetId, this.activePetId)
    if (isIntegrationTestEvent(event)) {
      const snapshot = this.getSnapshot(petId)
      return { snapshot, awards: [], levelBefore: snapshot.level, stageBefore: snapshot.evolutionStage }
    }

    const before = this.getSnapshot(petId)
    const awards = this.tables.applyEvent(petId, event, occurredAt)
    const unchanged = awards.length === 0 && event.state !== 'success'
    return {
      snapshot: unchanged ? before : this.getSnapshot(petId),
      awards,
      levelBefore: before.level,
      stageBefore: before.evolutionStage,
    }
  }

  getRecentLedger(petId = this.activePetId, limit = 20): ProgressionLedgerEntry[] {
    const safePetId = petIdOr(petId, this.defaultPetId)
    return this.tables.recentLedger(safePetId, Math.max(1, Math.min(50, Math.floor(limit))))
  }

  getInsights(petId = this.activePetId, limit = 20): ProgressionInsights {
    const safePetId = petIdOr(petId, this.defaultPetId)
    this.ensurePet(safePetId)
    const generatedAt = this.now()
    const today = this.localDate(generatedAt)
    const week = this.tables.totalsOn(safePetId, lastSevenLocalDates(today, this.localDate))
    return {
      petId: safePetId,
      localDate: today,
      todayXp: this.tables.xpOn(safePetId, today),
      firstCompletionClaimed: this.tables.hasClaimed(safePetId, `first-completion:${today}`),
      recent: this.getRecentLedger(safePetId, limit),
      averageDailyXp: averageDailyXp(week.activeDays, week.total),
      generatedAt,
    }
  }

  // 進度與成就分屬兩個資料庫檔，跨檔原子性由 growth-service 協調。
  resetGrowth(): number {
    return this.tables.reset()
  }

  compact(): void {
    this.database.compact()
  }

  close(): void {
    this.database.close()
  }

  private ensurePet(petId: string): void {
    if (this.ensuredPets.has(petId)) return
    this.tables.insertPet(petId, petId === this.defaultPetId)
    this.ensuredPets.add(petId)
  }
}
