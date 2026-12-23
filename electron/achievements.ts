import type { AgentStatusEvent } from '#shared/types/agent.ts'
import type { ProgressionSnapshot } from '#shared/types/progression.ts'
import type { AchievementSnapshot, AchievementUnlock } from '#shared/types/achievement.ts'
import { localDateKey, localHour as localHourOf } from '#shared/utils/local-date.ts'
import {
  achievementViews,
  evaluationContext,
  isRewardableEvent,
  safePetId,
  type AchievementCompletedSessionFact,
  type LocalTokenSyncOptions,
  type LocalTokenSyncResult,
  type LocalTokenUsageFact,
} from './achievements/rules.ts'
import { AchievementTables } from './achievements/store.ts'
import { type SqlitePragmaState, SqliteStore } from './storage/sqlite.ts'


export interface AchievementStoreOptions {
  now?: () => number
  localDate?: (timestamp: number) => string
  localHour?: (timestamp: number) => number
}

export class AchievementStore {
  private readonly database: SqliteStore
  private readonly tables: AchievementTables
  private readonly now: () => number
  private readonly localDate: (timestamp: number) => string
  private growthResetAt = 0

  constructor(filePath: string, options: AchievementStoreOptions = {}) {
    this.database = new SqliteStore(filePath, { relaxedSync: true })
    this.now = options.now ?? Date.now
    this.localDate = options.localDate ?? localDateKey
    this.tables = new AchievementTables(this.database, {
      now: this.now,
      localDate: this.localDate,
      localHour: options.localHour ?? localHourOf,
    })
    this.database.initialize(() => {
      this.database.migrate(this.tables.schemaSteps(), this.now)
      this.growthResetAt = this.tables.readGrowthResetAt()
    })
  }

  recordEvent(
    event: AgentStatusEvent,
    petIdValue: string,
    progression?: ProgressionSnapshot,
  ): AchievementUnlock[] {
    if (!isRewardableEvent(event)) return []
    const occurredAt = Number.isFinite(event.timestamp) ? event.timestamp : this.now()
    return this.tables.applyEvent(event, safePetId(petIdValue), occurredAt, progression)
  }

  reconcileCompletedSessions(
    facts: readonly AchievementCompletedSessionFact[],
    progressionForPet?: (petId: string) => ProgressionSnapshot | undefined,
  ): AchievementUnlock[] {
    return this.tables.reconcile(facts, this.growthResetAt, progressionForPet)
  }

  syncLocalTokenUsage(records: readonly LocalTokenUsageFact[], options: LocalTokenSyncOptions): LocalTokenSyncResult {
    const now = this.now()
    const compactBefore = Math.max(Number.isFinite(options.compactBefore) ? options.compactBefore : 0, this.growthResetAt)
    return this.tables.syncLocalUsage(records, compactBefore, now)
  }

  evaluateTokenAchievements(petIdValue: string, progression?: ProgressionSnapshot): AchievementUnlock[] {
    return this.tables.evaluateNow(safePetId(petIdValue), progression)
  }

  getSnapshot(petIdValue: string, progression?: ProgressionSnapshot): AchievementSnapshot {
    const petId = safePetId(petIdValue)
    const counts = this.tables.readCounts(petId, this.localDate(this.now()))
    const views = achievementViews(this.tables.unlockRecords(petId), evaluationContext(counts, false, progression))
    return { schemaVersion: 1, generatedAt: this.now(), petId, ...views }
  }

  getGrowthResetAt(): number {
    return this.growthResetAt
  }

  // `beforeCommit` 丟錯會整個回復，兩個資料庫要嘛一起重設要嘛都不動；`cutoff` 讓 reconcile 與本機 token 同步忽略重設之前的事實。
  resetGrowth(cutoff: number, beforeCommit?: () => void): void {
    const resetAt = Math.max(0, Math.floor(cutoff))
    this.tables.reset(resetAt, beforeCommit)
    this.growthResetAt = resetAt
  }

  compactLocalTokenUsage(before: number): number {
    return this.tables.compactLocalUsage(before)
  }

  compact(): void {
    this.database.compact()
  }

  close(): void {
    this.database.close()
  }

  getPragmaState(): SqlitePragmaState {
    return this.database.pragmas
  }
}
