import { evictOldest } from '#shared/utils/bounded-map.ts'
import { join } from 'node:path'
import type { HistoryStore } from './history.ts'
import type { HistoryTokenUsageRecord } from '#shared/types/history.ts'
import type { LocalUsageConfigDirs, ParsedUsage, UsageLogFormat } from './local-usage/format.ts'
import { LOCAL_USAGE_FORMATS } from './local-usage/formats.ts'
import { createUsageParserState, parseUsageChunk, type UsageParserState } from './local-usage/incremental.ts'
import { createUsageScanCache, filesUnder, openVerifiedUsageFile, yieldToEventLoop, type UsageFile, type UsageScanCache } from './local-usage/walk.ts'
import { hexDigest } from './safe-values.ts'

interface UsageRoot {
  format: UsageLogFormat
  directory: string
}

interface LocalUsageFileCacheEntry extends UsageParserState {
  dev: number
  ino: number
  size: number
  mtimeMs: number
  readEnd: number
}

export interface ProjectPathResolver {
  // Must register the project (not a read-only lookup): a project known only from historical logs still needs a row so its token totals are reachable from the History filter.
  trackSeen(value: unknown, seenAt?: number): { projectId: string } | null
}

export interface LocalUsageReaderOptions {
  homeDir: string
  /** Read at the start of every scan: CLAUDE_CONFIG_DIR／CODEX_HOME may only be known after the login-shell lookup. */
  configDirs?: () => LocalUsageConfigDirs
  history: HistoryStore
  now?: () => number
  maxFiles?: number
  maxFileBytes?: number
  maxTotalBytes?: number
  maxLineBytes?: number
  maxScanMs?: number
  importBatchRecords?: number
  clock?: () => number
  projectRouting?: ProjectPathResolver | null
  /** Called with every fresh record, already imported or not, so a downstream ledger can upsert idempotently. */
  onRecordsImported?: (records: readonly HistoryTokenUsageRecord[]) => void
}

export interface LocalUsageScanResult {
  filesScanned: number
  filesSkipped: number
  recordsParsed: number
  recordsImported: number
  filesDeferred: number
  pending: boolean
  /** 0 means the scan made no progress. */
  bytesRead: number
}

export interface LocalUsageScanDiagnostics extends LocalUsageScanResult {
  finishedAt: number
  durationMs: number
}

const PARSE_SLICE_BYTES = 1024 * 1024
// node:sqlite 寫入是同步的（單批 500 筆約佔住主執行緒 31ms、100 筆約 7ms），所以用小批次並在批次間讓出事件迴圈。
const DEFAULT_IMPORT_BATCH_RECORDS = 100

const DEFAULT_MAX_FILES = 2_000
const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_LINE_BYTES = 256 * 1024
const DEFAULT_MAX_SCAN_MS = 4_000

function* interleaveByRoot(perRoot: ReadonlyArray<{ root: UsageRoot, files: UsageFile[] }>): Generator<{ root: UsageRoot, file: UsageFile }> {
  const longest = perRoot.reduce((max, entry) => Math.max(max, entry.files.length), 0)
  for (let index = 0; index < longest; index += 1) {
    for (const { root, files } of perRoot) {
      const file = files[index]
      if (file) yield { root, file }
    }
  }
}

export class LocalUsageReader {
  private readonly configDirs: () => LocalUsageConfigDirs
  private readonly history: HistoryStore
  private readonly now: () => number
  private readonly maxFiles: number
  private readonly maxFileBytes: number
  private readonly maxTotalBytes: number
  private readonly maxLineBytes: number
  private readonly projectRouting: ProjectPathResolver | null
  private readonly maxScanMs: number
  private readonly clock: () => number
  private readonly importBatchRecords: number
  private readonly onRecordsImported: ((records: readonly HistoryTokenUsageRecord[]) => void) | null
  private readonly fileCache = new Map<string, LocalUsageFileCacheEntry>()
  private readonly scanCaches = new Map<string, UsageScanCache>()
  private activeScan: Promise<LocalUsageScanResult> | null = null
  private diagnostics: LocalUsageScanDiagnostics | null = null

  constructor(options: LocalUsageReaderOptions) {
    const { homeDir } = options
    this.configDirs = options.configDirs ?? (() => ({ claude: join(homeDir, '.claude'), codex: join(homeDir, '.codex') }))
    this.history = options.history
    this.now = options.now ?? Date.now
    this.maxFiles = Math.max(1, Math.min(DEFAULT_MAX_FILES, Math.floor(options.maxFiles ?? DEFAULT_MAX_FILES)))
    this.maxFileBytes = Math.max(64 * 1024, Math.min(DEFAULT_MAX_FILE_BYTES, Math.floor(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES)))
    this.maxTotalBytes = Math.max(this.maxFileBytes, Math.min(DEFAULT_MAX_TOTAL_BYTES, Math.floor(options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES)))
    this.maxLineBytes = Math.max(4 * 1024, Math.min(DEFAULT_MAX_LINE_BYTES, Math.floor(options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES)))
    this.projectRouting = options.projectRouting ?? null
    this.maxScanMs = Math.max(50, Math.min(60_000, Math.floor(options.maxScanMs ?? DEFAULT_MAX_SCAN_MS)))
    this.clock = options.clock ?? (() => performance.now())
    this.importBatchRecords = Math.max(1, Math.min(5_000, Math.floor(options.importBatchRecords ?? DEFAULT_IMPORT_BATCH_RECORDS)))
    this.onRecordsImported = options.onRecordsImported ?? null
  }

  scan(): Promise<LocalUsageScanResult> {
    if (this.activeScan) return this.activeScan
    this.activeScan = this.scanNow().finally(() => {
      this.activeScan = null
    })
    return this.activeScan
  }

  getDiagnostics(): LocalUsageScanDiagnostics | null {
    return this.diagnostics
  }

  private async scanNow(): Promise<LocalUsageScanResult> {
    const startedAt = Date.now()
    const dirs = this.configDirs()
    const roots: UsageRoot[] = Object.values<UsageLogFormat>(LOCAL_USAGE_FORMATS)
      .flatMap(format => format.directories(dirs).map(directory => ({ format, directory })))
    const result: LocalUsageScanResult = {
      filesScanned: 0, filesSkipped: 0, recordsParsed: 0, recordsImported: 0, filesDeferred: 0, pending: false, bytesRead: 0,
    }
    const cutoff = this.history.localUsageSince(this.now())
    let remainingFiles = this.maxFiles
    let remainingBytes = this.maxTotalBytes

    // Interleave roots so a slow or large Codex tree can never starve the Claude roots of the read budget.
    const perRoot: Array<{ root: UsageRoot, files: UsageFile[] }> = []
    for (const root of roots) {
      if (remainingFiles <= 0) break
      const files = await filesUnder(root.directory, remainingFiles, cutoff, this.scanCaches.get(root.directory) ?? this.newScanCache(root.directory), root.format.datePartitioned, this.now())
      remainingFiles -= files.length
      perRoot.push({ root, files })
    }
    // The budget starts after the walk, or directory listing time could leave every file deferred.
    const deadline = this.clock() + this.maxScanMs
    let scanBytes = 0

    for (const { root, file } of interleaveByRoot(perRoot)) {
      const { path: filePath, ...stat } = file
      await yieldToEventLoop()
      const cacheKey = `${root.format.provider}:${filePath}`
      const previous = this.fileCache.get(cacheKey)
      const sameFile = previous && previous.dev === stat.dev && previous.ino === stat.ino
      if (
        sameFile && previous.mtimeMs === stat.mtimeMs && previous.size === stat.size
        && previous.readEnd >= stat.size
      ) {
        this.rememberFile(cacheKey, previous)
        continue
      }
      const appendedOnly = Boolean(sameFile && previous && stat.size > previous.size)
      const resumePartial = Boolean(sameFile && previous && previous.readEnd < previous.size && stat.size >= previous.size)
      const parserState: UsageParserState = (appendedOnly || resumePartial) && previous
        ? {
            readOffset: previous.readOffset,
            nextLineNumber: previous.nextLineNumber,
            discardingLongLine: previous.discardingLongLine,
            format: { ...previous.format },
          }
        : createUsageParserState(root.format)
      const readStart = appendedOnly || resumePartial ? parserState.readOffset : 0
      // At least one slice is read per scan so a budget-limited scan always makes progress.
      if (remainingBytes <= 0 || (scanBytes > 0 && this.clock() >= deadline)) {
        // Leave this file's cache entry untouched so the next scan resumes here instead of dropping the file.
        result.filesDeferred += 1
        continue
      }
      const readEnd = Math.min(stat.size, readStart + this.maxFileBytes, readStart + remainingBytes)
      const opened = await openVerifiedUsageFile(filePath, stat)
      if (!opened) { result.filesSkipped += 1; continue }
      const fileKey = hexDigest(`${root.format.provider}:${filePath}`, 48)
      const records = new Map<string, ParsedUsage>()
      let position = readStart
      // Deferred only when a budget stopped the read, never when the file simply ended early.
      let stoppedOnBudget = false
      try {
        const end = Math.min(readEnd, opened.size)
        let carry: Buffer = Buffer.alloc(0)
        while (position < end) {
          const want = Math.min(PARSE_SLICE_BYTES, end - position)
          const slice = Buffer.allocUnsafe(want)
          const { bytesRead } = await opened.handle.read(slice, 0, want, position)
          if (bytesRead <= 0) break
          position += bytesRead
          remainingBytes -= bytesRead
          scanBytes += bytesRead
          const fresh = slice.subarray(0, bytesRead)
          const chunk = carry.length > 0 ? Buffer.concat([carry, fresh]) : fresh
          const chunkStart = position - chunk.length
          for (const record of parseUsageChunk(
            root.format, fileKey, chunk, chunkStart, this.maxLineBytes, parserState,
          )) records.set(record.dedupeKey, record)
          carry = Buffer.from(chunk.subarray(Math.max(0, parserState.readOffset - chunkStart)))
          if (position < end) {
            if (this.clock() >= deadline) { stoppedOnBudget = true; break }
            await yieldToEventLoop()
          }
        }
        if (!stoppedOnBudget && readEnd < stat.size && position >= readEnd) stoppedOnBudget = true
      } catch {
        result.filesSkipped += 1
        continue
      } finally {
        await opened.handle.close().catch(() => undefined)
      }
      result.filesScanned += 1
      if (stoppedOnBudget) result.filesDeferred += 1
      const unique = [...records.values()]
      result.recordsParsed += unique.length
      result.recordsImported += await this.importRecords(unique)
      this.rememberFile(cacheKey, { ...stat, ...parserState, readEnd: position })
    }
    result.bytesRead = scanBytes
    result.pending = result.filesDeferred > 0
    this.diagnostics = { ...result, finishedAt: Date.now(), durationMs: Date.now() - startedAt }
    return result
  }

  private async importRecords(records: ParsedUsage[]): Promise<number> {
    const since = this.history.localUsageSince(this.now())
    const fresh = records.filter(record => record.occurredAt > since)
    // Resolve each distinct cwd once (including negative results); trackSeen gets the newest usage time.
    const latestByCwd = new Map<string, number>()
    for (const record of fresh) {
      if (!record.cwd) continue
      latestByCwd.set(record.cwd, Math.max(latestByCwd.get(record.cwd) ?? 0, record.occurredAt))
    }
    const projectByCwd = new Map<string, string | undefined>()
    for (const [cwd, seenAt] of latestByCwd) {
      projectByCwd.set(cwd, this.projectRouting?.trackSeen(cwd, seenAt)?.projectId)
    }
    let imported = 0
    for (let offset = 0; offset < fresh.length; offset += this.importBatchRecords) {
      // 批次之間會讓出事件迴圈，使用者可能剛清除歷史：界線必須和寫入在同一個同步區段重讀。
      const boundary = this.history.localUsageSince(this.now())
      const batch = fresh.slice(offset, offset + this.importBatchRecords)
        .filter(record => record.occurredAt > boundary)
        .map(record => ({ ...record, projectId: record.cwd ? projectByCwd.get(record.cwd) : undefined }))
      imported += this.history.recordTokenUsageBatch(batch)
      if (this.onRecordsImported && batch.length > 0) {
        // A downstream ledger failure must never stop History from importing.
        try { this.onRecordsImported(batch) } catch (error) { console.error('Local usage consumer failed', error) }
      }
      if (offset + this.importBatchRecords < fresh.length) await yieldToEventLoop()
    }
    return imported
  }

  private newScanCache(directory: string): UsageScanCache {
    const cache = createUsageScanCache()
    this.scanCaches.set(directory, cache)
    return cache
  }

  private rememberFile(key: string, entry: LocalUsageFileCacheEntry): void {
    this.fileCache.delete(key)
    this.fileCache.set(key, entry)
    evictOldest(this.fileCache, this.maxFiles)
  }
}
