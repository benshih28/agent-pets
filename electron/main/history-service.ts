import type { BrowserWindow } from 'electron'
import { IPC } from '#shared/ipc/contract.ts'
import type { HistorySummary, HistoryTokenUsageRecord } from '#shared/types/history.ts'
import type { HistoryStore } from '../history.ts'
import { createLatestValueCoalescer } from '../ipc/broadcast-coalescer.ts'
import { emit } from '../ipc/emit.ts'
import { createVisibleSender } from '../ipc/progression-broadcast-gate.ts'
import type { LocalUsageReader, LocalUsageReaderOptions } from '../local-usage.ts'
import { openWithCorruptionRecovery } from './db-recovery.ts'
import { LOCAL_USAGE_TICK_MS, localUsageCatchUpDelayMs, shouldRunLocalUsageTick } from './scan-schedule.ts'

export const HISTORY_STORE_RETRY_DELAYS_MS = [30_000, 120_000, 600_000] as const
export const STARTUP_DEFERRED_WORK_MS = 10_000
export const HISTORY_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000
// Opening the History tab must not rescan the log tree each time; the 60s timer is the regular cadence.
export const LOCAL_USAGE_MIN_SCAN_INTERVAL_MS = 10_000

export interface HistoryServiceDeps {
  isQuitting(): boolean
  /** 用量紀錄歸到哪個專案；沒有路由資料庫時為 null。 */
  projectRouting(): LocalUsageReaderOptions['projectRouting']
  pruneProgression(): void
  databasePath(): string
  openStore(databasePath: string): HistoryStore
  createLocalUsageReader(options: LocalUsageReaderOptions): LocalUsageReader
  homeDir(): string
  configDirs: LocalUsageReaderOptions['configDirs']
  isOnBatteryPower(): boolean
  onRecovered(): void
  /** 廣播由呼叫端合併。 */
  onHistoryUpdated(): void
  onLocalRecordsImported(records: readonly HistoryTokenUsageRecord[], retentionDays: number): void
  onLocalScanFinished(): void
  onDeferredStartupWork(): void
  logError(message: string, error?: unknown): void
  now?: () => number
}

export interface HistoryService {
  store(): HistoryStore | null
  /** 結束程式前要等它收尾的掃描。 */
  pendingScan(): Promise<void> | null
  summary(petId: string, projectId?: string, rangeDays?: number): HistorySummary | null
  start(): void
  refreshLocalUsage(options?: { catchUp?: boolean }): Promise<void>
  dispose(): void
}

function unref(handle: ReturnType<typeof setTimeout>): void {
  handle.unref?.()
}

export function createHistoryService(deps: HistoryServiceDeps): HistoryService {
  const now = deps.now ?? (() => Date.now())
  let store: HistoryStore | null = null
  let reader: LocalUsageReader | null = null
  let scan: Promise<void> | null = null
  let scanTimer: ReturnType<typeof setInterval> | null = null
  let retryAttempt = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let deferredWorkTimer: ReturnType<typeof setTimeout> | null = null
  let pruneTimer: ReturnType<typeof setInterval> | null = null
  let catchUpTimer: ReturnType<typeof setTimeout> | null = null
  let lastScanAt = 0
  let stalledScans = 0

  async function refreshLocalUsage(options: { catchUp?: boolean } = {}): Promise<void> {
    if (!reader || scan) return scan ?? undefined
    if (!options.catchUp && now() - lastScanAt < LOCAL_USAGE_MIN_SCAN_INTERVAL_MS) return
    scan = reader.scan()
      .then(result => {
        lastScanAt = now()
        if (result.recordsImported > 0) deps.onHistoryUpdated()
        deps.onLocalScanFinished()
        stalledScans = result.bytesRead > 0 ? 0 : stalledScans + 1
        const delay = localUsageCatchUpDelayMs(result.pending, deps.isOnBatteryPower(), stalledScans)
        if (delay !== null && !catchUpTimer && !deps.isQuitting()) {
          catchUpTimer = setTimeout(() => {
            catchUpTimer = null
            void refreshLocalUsage({ catchUp: true })
          }, delay)
          unref(catchUpTimer)
        }
      })
      .catch(error => {
        deps.logError('Local token usage scan failed', error)
      })
      .finally(() => {
        scan = null
      })
    return scan
  }

  function clearPruneTimer(): void {
    if (pruneTimer) clearInterval(pruneTimer)
    pruneTimer = null
  }

  function scheduleRetry(): void {
    const delay = HISTORY_STORE_RETRY_DELAYS_MS[retryAttempt]
    if (delay === undefined || retryTimer || deps.isQuitting()) return
    retryAttempt += 1
    retryTimer = setTimeout(() => {
      retryTimer = null
      start()
    }, delay)
    unref(retryTimer)
  }

  function start(): void {
    if (store) return
    try {
      const databasePath = deps.databasePath()
      store = openWithCorruptionRecovery(
        databasePath,
        () => deps.openStore(databasePath),
        {
          log: (message, detail) => deps.logError(message, detail),
          verify: opened => opened.quickCheck(),
          dispose: opened => opened.close(),
          onRecovered: () => deps.onRecovered(),
        },
      )
      if (!store) throw new Error('History database could not be opened')
      retryAttempt = 0
      const history = store
      const retentionDays = history.getRetentionDays()
      reader = deps.createLocalUsageReader({
        homeDir: deps.homeDir(),
        configDirs: deps.configDirs,
        history,
        projectRouting: deps.projectRouting(),
        onRecordsImported: records => deps.onLocalRecordsImported(records, retentionDays),
      })
      let scanTick = 0
      scanTimer = setInterval(() => {
        scanTick += 1
        if (!shouldRunLocalUsageTick(scanTick, deps.isOnBatteryPower())) return
        void refreshLocalUsage()
      }, LOCAL_USAGE_TICK_MS)
      unref(scanTimer)
      if (deferredWorkTimer) clearTimeout(deferredWorkTimer)
      deferredWorkTimer = setTimeout(() => {
        deferredWorkTimer = null
        deps.onDeferredStartupWork()
        void refreshLocalUsage()
      }, STARTUP_DEFERRED_WORK_MS)
      unref(deferredWorkTimer)
      clearPruneTimer()
      pruneTimer = setInterval(() => {
        void store?.pruneInBatches().catch(error => deps.logError('History prune failed', error))
        try { deps.pruneProgression() } catch (error) { deps.logError('XP activity prune failed', error) }
      }, HISTORY_PRUNE_INTERVAL_MS)
      unref(pruneTimer)
    } catch (error) {
      // A broken history database must not prevent the pet, event receiver, XP, or permission controls from booting.
      deps.logError('History storage is unavailable', error)
      clearPruneTimer()
      try { store?.close() } catch {}
      store = null
      reader = null
      scheduleRetry()
    }
  }

  function summary(petId: string, projectId?: string, rangeDays = 7): HistorySummary | null {
    if (!store) return null
    const stored = store.getSummary(petId, projectId, rangeDays)
    const last = reader?.getDiagnostics()
    if (!last) return stored
    const { finishedAt, durationMs, filesScanned, filesSkipped, filesDeferred } = last
    return { ...stored, scan: { finishedAt, durationMs, filesScanned, filesSkipped, filesDeferred } }
  }

  function dispose(): void {
    if (scanTimer) clearInterval(scanTimer)
    scanTimer = null
    if (deferredWorkTimer) clearTimeout(deferredWorkTimer)
    deferredWorkTimer = null
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    if (catchUpTimer) clearTimeout(catchUpTimer)
    catchUpTimer = null
    clearPruneTimer()
    reader = null
    scan = null
    store?.close()
    store = null
  }

  return { store: () => store, pendingScan: () => scan, summary, start, refreshLocalUsage, dispose }
}

const UPDATED_COALESCE_MS = 1_000

/** 看不到的視窗先記著，顯示時再補送；同一秒內的變更只送一次。 */
export function createHistoryBroadcast(getWindows: () => readonly (BrowserWindow | null)[]) {
  const sender = createVisibleSender<BrowserWindow>()
  const deliver = (window: BrowserWindow): void => emit(window, IPC.history.onHistoryUpdated)
  const queue = createLatestValueCoalescer<void>(
    () => { for (const window of getWindows()) sender.send(window, deliver) },
    callback => { setTimeout(callback, UPDATED_COALESCE_MS).unref?.() },
  )
  return {
    updated: (): void => queue(),
    resync: (window: BrowserWindow): void => sender.resync(window, deliver),
  }
}
