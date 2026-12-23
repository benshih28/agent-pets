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
import { clearHistory, pruneEvents, pruneExpired, pruneInBatches, type PruneStep } from './history/retention.ts'
import { historySchemaSteps } from './history/schema.ts'
import { SessionSearchIndex } from './history/search-index.ts'
import { isHistorySessionId } from './history/session-query.ts'
import { HOUR_MS, readUsageDayRows, readUsageHourRows, type UsageTotalsRow } from './history/usage-reads.ts'
import { asInteger, type SqlitePragmaState, SqliteStore } from './storage/sqlite.ts'

export interface HistoryStoreOptions {
  now?: () => number
  localDate?: (timestamp: number) => string
  /** Local UTC offset in minutes (+330 for India). */
  timezoneOffsetMinutes?: (timestamp: number) => number
  retentionDays?: number
  /** 用量資料改變且交易提交後呼叫；一般事件與額度快照不會觸發。 */
  onUsageChanged?: () => void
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
  private readonly onUsageChanged: (() => void) | undefined
  private usageRevision = 0
  private usageDirty = false

  constructor(filePath: string, options: HistoryStoreOptions = {}) {
    this.database = new SqliteStore(filePath, { relaxedSync: true })
    this.now = options.now ?? Date.now
    this.localDate = options.localDate ?? localDateKey
    this.onUsageChanged = options.onUsageChanged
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
      if (count === 0) rebuildDailyStats(this.database, this.localDate)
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
    const recorded = this.recorder.recordTokenUsage(record, receivedAt)
    this.noteUsageChange(recorded)
    return recorded
  }

  recordTokenUsageBatch(records: readonly HistoryTokenUsageRecord[], receivedAt = this.now()): number {
    const imported = this.recorder.recordTokenUsageBatch(records, receivedAt)
    this.noteUsageChange(imported > 0)
    return imported
  }

  /** 同一個資料庫實例內，只有用量資料改變時遞增；快取要連同實例一起比對。 */
  get usageVersion(): number {
    return this.usageRevision
  }

  get inTransaction(): boolean {
    return this.database.inTransaction
  }

  usageDayRows(from: string, to: string): UsageTotalsRow<string>[] {
    return readUsageDayRows(this.database, from, to)
  }

  usageHourRows(from: number, to: number): UsageTotalsRow<number>[] {
    return readUsageHourRows(this.database, from, to)
  }

  /**
   * 第一個完整的 UTC 整點。匯入只收晚於界線（清除時間、保留期限取晚者）的紀錄，
   * 修剪只刪早於保留期限的，所以嚴格晚於界線的資料都在；界線所在的那一小時不完整。
   */
  usageHourSince(): number {
    return (Math.floor(this.localUsageSince(this.now()) / HOUR_MS) + 1) * HOUR_MS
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
    this.noteUsageChange(true)
  }

  prune(): number {
    const { events, usage } = pruneEvents(this.database, this.cutoff())
    this.noteUsageChange(usage)
    return events
  }

  compact(): void {
    if (!this.database.inTransaction) this.flushQueued()
    this.database.compact()
  }

  rebuildDailyStats(): void {
    rebuildDailyStats(this.database, this.localDate)
    this.noteUsageChange(true)
  }

  quickCheck(): boolean {
    return this.database.quickCheck()
  }

  close(): void {
    if (!this.database.isOpen) return
    this.flushQueued()
    this.database.close()
  }

  pruneBatch(limit = PRUNE_BATCH_ROWS): PruneStep {
    this.flushQueued()
    const step = pruneExpired(this.database, this.searchIndex, this.cutoff(), Math.max(1, Math.floor(limit)))
    this.noteUsageChange(step.usage)
    return step
  }

  pruneInBatches(
    limit = PRUNE_BATCH_ROWS,
    yieldToEventLoop: () => Promise<void> = () => new Promise(resolve => { setImmediate(resolve) }),
  ): Promise<{ events: number, sessions: number }> {
    return pruneInBatches(() => this.pruneBatch(limit), () => this.database.isOpen, yieldToEventLoop)
  }

  batch<T>(work: () => T): T {
    let result: T
    try {
      result = this.database.transaction(work)
    } catch (error) {
      if (!this.database.inTransaction) this.usageDirty = false
      throw error
    }
    this.noteUsageChange(false)
    return result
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

  // 外層交易還沒提交時只記著，由 batch() 在提交後補發。
  private noteUsageChange(changed: boolean): void {
    this.usageDirty ||= changed
    if (!this.usageDirty || this.database.inTransaction) return
    this.usageDirty = false
    this.usageRevision += 1
    try {
      this.onUsageChanged?.()
    } catch (error) {
      console.error('Usage change listener failed', error)
    }
  }

  private cutoff(): number {
    return this.now() - this.retentionDays * DAY_MS
  }
}
