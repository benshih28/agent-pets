// SQLite 歷史紀錄的對外介面；各職責在 electron/history/。
import { DEFAULT_RETENTION_DAYS } from './history/values.ts'
import { DAY_MS } from '#shared/utils/time.ts'
import type { AgentStatusEvent } from '#shared/types/agent.ts'
import type {
  HistoryExport,
  HistorySessionDetail,
  HistorySessionPage,
  HistorySummary,
  HistoryTokenUsageRecord,
  HistoryUsageBlock,
} from '#shared/types/history.ts'
import { localDateKey } from '#shared/utils/local-date.ts'
import { DEFAULT_PET_ID } from '#shared/utils/pet-id.ts'
import type { AchievementCompletedSessionFact } from './achievements/rules.ts'
import { forEachCompletedSession, rebuildDailyStats } from './history/aggregates.ts'
import { ACHIEVEMENT_RECONCILED_KEY, readMetadata, writeMetadata } from './history/metadata.ts'
import {
  readExport,
  localUsageSince,
  readSessionDetail,
  readSessionPage,
  readSummary,
  readUsageBlocks,
  type QueryDependencies,
} from './history/queries.ts'
import { EventQueue, type HistoryQueuedEvent, type QueueCommit } from './history/queue.ts'
import { recordQuotaSnapshot } from './history/quota.ts'
import { HistoryRecorder } from './history/recorder.ts'
import { clearHistory, pruneEvents, pruneExpired, pruneInBatches } from './history/retention.ts'
import { historySchemaSteps } from './history/schema.ts'
import { SessionSearchIndex } from './history/search-index.ts'
import { isHistorySessionId } from './history/session-query.ts'
import { asInteger, type SqlitePragmaState, SqliteStore } from './storage/sqlite.ts'

export interface HistoryStoreOptions {
  now?: () => number
  localDate?: (timestamp: number) => string
  /** Local UTC offset in minutes (+330 for India). */
  timezoneOffsetMinutes?: (timestamp: number) => number
  retentionDays?: number
}

const MAX_RETENTION_DAYS = 3650
const PRUNE_BATCH_ROWS = 5000

export class HistoryStore {
  private readonly database: SqliteStore
  private readonly searchIndex: SessionSearchIndex
  private readonly recorder: HistoryRecorder
  private readonly queries: QueryDependencies
  private readonly queue: EventQueue
  private readonly now: () => number
  private readonly localDate: (timestamp: number) => string
  private readonly retentionDays: number

  constructor(filePath: string, options: HistoryStoreOptions = {}) {
    this.database = new SqliteStore(filePath, { relaxedSync: true })
    this.now = options.now ?? Date.now
    this.localDate = options.localDate ?? localDateKey
    this.retentionDays = Math.min(MAX_RETENTION_DAYS, Math.max(1, Math.floor(options.retentionDays ?? DEFAULT_RETENTION_DAYS)))
    this.searchIndex = new SessionSearchIndex(this.database)
    const shared = { database: this.database, searchIndex: this.searchIndex, now: this.now, localDate: this.localDate }
    this.recorder = new HistoryRecorder(shared)
    this.queries = {
      ...shared,
      timezoneOffsetMinutes: options.timezoneOffsetMinutes ?? (timestamp => -new Date(timestamp).getTimezoneOffset()),
      retentionDays: this.retentionDays,
    }
    this.queue = new EventQueue({
      isOpen: () => this.database.isOpen,
      commit: items => this.commitQueued(items),
      timers: {
        setImmediate: callback => setImmediate(callback),
        clearImmediate: handle => clearImmediate(handle),
        setTimeout: (callback, delay) => setTimeout(callback, delay),
        clearTimeout: handle => clearTimeout(handle),
      },
    })
    this.database.initialize(() => {
      this.database.migrate(historySchemaSteps(this.database, this.searchIndex, this.localDate), this.now)
      pruneEvents(this.database, this.cutoff())
      const count = asInteger(this.database.prepare('SELECT COUNT(*) AS count FROM daily_stats').get()?.count)
      if (count === 0) this.rebuildDailyStats()
    })
  }

  getPragmaState(): SqlitePragmaState {
    return this.database.pragmas
  }

  getRetentionDays(): number {
    return this.retentionDays
  }

  localUsageSince(now: number): number {
    return localUsageSince(this.database, now, this.retentionDays)
  }

  recordEvent(event: AgentStatusEvent, petId = DEFAULT_PET_ID, receivedAt = this.now()): boolean {
    return this.recorder.recordEvent(event, petId, receivedAt)
  }

  recordTokenUsage(record: HistoryTokenUsageRecord, receivedAt = this.now()): boolean {
    // Local logs describe the account, not the selected pet: a global bucket keeps token totals from dropping to zero on pet switch.
    return this.recorder.recordTokenUsage(record, receivedAt)
  }

  recordTokenUsageBatch(records: readonly HistoryTokenUsageRecord[], receivedAt = this.now()): number {
    return this.recorder.recordTokenUsageBatch(records, receivedAt)
  }

  recordQuotaSnapshot(value: unknown): boolean {
    return recordQuotaSnapshot(this.database, value, this.now)
  }

  getSummary(petId = DEFAULT_PET_ID, projectId?: string, rangeDays: number = 7): HistorySummary {
    this.flushQueued()
    return readSummary(this.queries, petId, projectId, rangeDays)
  }

  // Account-level: ignores pet and project filters.
  getUsageBlocks(): HistoryUsageBlock[] {
    return readUsageBlocks(this.queries)
  }

  // Validated here as well as in IPC so a direct caller cannot pass an unbounded limit or a raw fragment.
  listSessions(petId = DEFAULT_PET_ID, input: unknown = {}): HistorySessionPage {
    this.flushQueued()
    return readSessionPage(this.queries, petId, input)
  }

  getSessionDetail(petId: string, sessionId: unknown): HistorySessionDetail | null {
    if (!isHistorySessionId(sessionId)) return null
    this.flushQueued()
    return readSessionDetail(this.queries, petId, sessionId)
  }

  getExport(petId = DEFAULT_PET_ID, projectId?: string, rangeDays: number = 7, growth?: unknown): HistoryExport {
    this.flushQueued()
    return readExport(this.queries, petId, projectId, rangeDays, growth)
  }

  getAchievementReconciledAt(): number {
    const value = Number(readMetadata(this.database, ACHIEVEMENT_RECONCILED_KEY))
    return Number.isFinite(value) && value > 0 ? value : 0
  }

  setAchievementReconciledAt(timestamp: number): void {
    writeMetadata(this.database, ACHIEVEMENT_RECONCILED_KEY, String(Math.max(0, Math.floor(timestamp))))
  }

  // Overlap with already-recorded sessions is harmless: the achievement store de-duplicates by session key.
  getAchievementCompletedSessions(sinceMs = 0): AchievementCompletedSessionFact[] {
    this.flushQueued()
    const completed: AchievementCompletedSessionFact[] = []
    forEachCompletedSession(this.database, sinceMs, fact => { completed.push(fact) })
    return completed
  }

  clear(): void {
    this.queue.clear()
    clearHistory(this.database, this.searchIndex, this.now)
  }

  prune(): number {
    return pruneEvents(this.database, this.cutoff())
  }

  compact(): void {
    if (!this.database.inTransaction) this.flushQueued()
    this.database.compact()
  }

  rebuildDailyStats(): void {
    rebuildDailyStats(this.database, this.localDate)
  }

  quickCheck(): boolean {
    return this.database.quickCheck()
  }

  close(): void {
    if (!this.database.isOpen) return
    this.flushQueued()
    this.database.close()
  }

  pruneBatch(limit = PRUNE_BATCH_ROWS): { events: number, sessions: number, more: boolean } {
    this.flushQueued()
    return pruneExpired(this.database, this.searchIndex, this.cutoff(), Math.max(1, Math.floor(limit)))
  }

  pruneInBatches(
    limit = PRUNE_BATCH_ROWS,
    yieldToEventLoop: () => Promise<void> = () => new Promise(resolve => { setImmediate(resolve) }),
  ): Promise<{ events: number, sessions: number }> {
    return pruneInBatches(() => this.pruneBatch(limit), () => this.database.isOpen, yieldToEventLoop)
  }

  batch<T>(work: () => T): T {
    return this.database.transaction(work)
  }

  queueEvent(event: AgentStatusEvent, petId = DEFAULT_PET_ID, onRecorded?: () => void): void {
    if (!this.database.isOpen) return
    this.queue.push({ event, petId, receivedAt: this.now(), onRecorded })
  }

  flushQueued(): number {
    return this.queue.flush()
  }

  private commitQueued(items: readonly HistoryQueuedEvent[]): QueueCommit {
    const callbacks = new Set<() => void>()
    let recorded = 0
    this.database.transaction(() => {
      for (const item of items) {
        try {
          // 一筆失敗只復原自己，同批其他事件照常寫入。
          if (this.database.savepoint(() => this.recordEvent(item.event, item.petId, item.receivedAt))) {
            recorded += 1
            if (item.onRecorded) callbacks.add(item.onRecorded)
          }
        } catch (error) {
          console.error('History event handling failed', error)
        }
      }
    })
    return { recorded, callbacks }
  }

  private cutoff(): number {
    return this.now() - this.retentionDays * DAY_MS
  }
}
