// 讀取端：摘要、session 清單與明細、用量區塊、匯出。
import { DAY_MS } from '#shared/utils/time.ts'
import type { AgentState } from '#shared/types/agent.ts'
import {
  HISTORY_SESSION_TIMELINE_MAX,
  type HistoryAgentStat,
  type HistoryDailyStat,
  type HistoryExport,
  type HistoryModelStat,
  type HistorySessionDetail,
  type HistorySessionListItem,
  type HistorySessionPage,
  type HistorySessionQuery,
  type HistorySessionTimelineEntry,
  type HistorySummary,
  type HistoryTokenQuality,
  type HistoryUsageBlock,
} from '#shared/types/history.ts'
import { isProjectId } from '#shared/types/id-patterns.ts'
import { dateOffset } from '#shared/utils/local-date.ts'
import { latestUsageBlocks, USAGE_BLOCK_MS, type UsageBlockEntry } from '#shared/utils/usage-blocks.ts'
import { asInteger, type SqliteRow, type SqliteStore } from '../storage/sqlite.ts'
import { LOCAL_USAGE_CUTOFF_KEY, readMetadata } from './metadata.ts'
import { latestQuotaSnapshot } from './quota.ts'
import type { SessionSearchIndex } from './search-index.ts'
import {
  SESSION_LIST_COLUMNS,
  buildSessionListQuery,
  foldSessionUsage,
  mapSessionRow,
  normalizeSessionQuery,
} from './session-query.ts'
import {
  LOCAL_USAGE_PET_ID,
  isTokenQuality,
  mergeTokenQuality,
  safeModelId,
  safePetId,
  safeText,
  sanitizeToolName,
} from './values.ts'

const HISTORY_RANGES: readonly number[] = [7, 30, 90]
// 只回看 24 小時；連續 24 小時沒有空檔時，區塊起點會從窗口內第一筆重新對齊。
const USAGE_BLOCK_LOOKBACK_MS = DAY_MS
const MAX_USAGE_BLOCK_ROWS = 50_000
const MAX_EXPORT_SESSIONS = 1000

export interface QueryDependencies {
  database: SqliteStore
  searchIndex: SessionSearchIndex
  now: () => number
  localDate: (timestamp: number) => string
  timezoneOffsetMinutes: (timestamp: number) => number
  retentionDays: number
}

/** 本機用量從這個時間起才可信：清除歷史的時間點與保留期限，取較晚者。 */
export function localUsageSince(database: SqliteStore, now: number, retentionDays: number): number {
  const cleared = Number(readMetadata(database, LOCAL_USAGE_CUTOFF_KEY))
  return Math.max(Number.isFinite(cleared) ? cleared : 0, 0, now - retentionDays * DAY_MS)
}

export function readSummary(deps: QueryDependencies, petId: string, projectId: string | undefined, rangeDays: number): HistorySummary {
  const { database, localDate, retentionDays } = deps
  const safePet = safePetId(petId)
  const safeProject = isProjectId(projectId) ? projectId : null
  const span = HISTORY_RANGES.includes(rangeDays) ? rangeDays : 7
  const today = localDate(deps.now())
  const dates = Array.from({ length: span }, (_, index) => dateOffset(today, index - (span - 1)))
  const previousDates = Array.from({ length: span }, (_, index) => dateOffset(today, index - (2 * span - 1)))
  // Local token rows live in the shared LOCAL_USAGE_PET_ID bucket, so a project filter must still include it or totals read zero.
  const projectClause = safeProject ? 'AND project_id = ?' : ''
  const rows = database.prepare(`
    SELECT local_date, adapter_id, sessions_completed, sessions_failed, active_ms,
           token_input, token_output, token_cache_read, token_cache_write, token_quality
    FROM daily_stats
    WHERE pet_id IN (?, ?) ${projectClause} AND local_date BETWEEN ? AND ?
  `).all(
    ...(safeProject ? [safePet, LOCAL_USAGE_PET_ID, safeProject] : [safePet, LOCAL_USAGE_PET_ID]),
    previousDates[0],
    today,
  )
  // A day has one aggregate row per project and adapter; fold them or sessions and tokens drop from the HUD.
  const currentDates = new Set(dates)
  const previousSet = new Set(previousDates)
  const byDate = new Map<string, HistoryDailyStat>()
  const byAgent = new Map<string, HistoryDailyStat>()
  let previousTotals = emptyDaily('previous')
  for (const row of rows) {
    const date = String(row.local_date)
    const stat = dailyStat(date, row)
    if (previousSet.has(date)) {
      previousTotals = addDaily(previousTotals, stat)
      continue
    }
    if (!currentDates.has(date)) continue
    byDate.set(date, addDaily(byDate.get(date) ?? emptyDaily(date), stat))
    const adapterId = safeText(row.adapter_id, 'unknown')
    byAgent.set(adapterId, addDaily(byAgent.get(adapterId) ?? emptyDaily(adapterId), stat))
  }
  const days = dates.map(localDate => byDate.get(localDate) ?? emptyDaily(localDate))
  const totals = days.reduce((sum, day) => addDaily(sum, day), emptyDaily('total'))
  const agents: HistoryAgentStat[] = [...byAgent.entries()]
    .map(([adapterId, { localDate: _ignored, ...agent }]) => ({ adapterId, ...agent }))
    .sort((a, b) =>
      (b.tokenInput + b.tokenOutput) - (a.tokenInput + a.tokenOutput)
      || b.activeMs - a.activeMs
      || a.adapterId.localeCompare(b.adapterId))
  const quota = latestQuotaSnapshot(database)
  const models = modelStats(database, dates[0]!, today, safeProject)
  return {
    schemaVersion: 1,
    generatedAt: deps.now(),
    petId: safePet,
    ...(safeProject ? { projectId: safeProject } : {}),
    retentionDays,
    rangeDays: span,
    localDate: today,
    days,
    totals,
    previousTotals: { ...previousTotals, localDate: 'previous' },
    agents,
    models,
    usageBlocks: readUsageBlocks(deps),
    tokenQuality: totals.tokenQuality,
    tokenTrackingSince: localUsageSince(database, deps.now(), retentionDays),
    quota,
  }
}

function modelStats(database: SqliteStore, fromDate: string, toDate: string, projectId: string | null): HistoryModelStat[] {
  const rows = database.prepare(`
    SELECT adapter_id, model,
           SUM(token_input) AS token_input, SUM(token_output) AS token_output,
           SUM(token_cache_read) AS token_cache_read, SUM(token_cache_write) AS token_cache_write
    FROM daily_model_stats
    WHERE local_date BETWEEN ? AND ? ${projectId ? 'AND project_id = ?' : ''}
    GROUP BY adapter_id, model
  `).all(...(projectId ? [fromDate, toDate, projectId] : [fromDate, toDate]))
  return rows
    .map(row => ({
      adapterId: safeText(row.adapter_id, 'unknown'),
      model: safeModelId(row.model),
      tokenInput: Math.max(0, asInteger(row.token_input)),
      tokenOutput: Math.max(0, asInteger(row.token_output)),
      tokenCacheRead: Math.max(0, asInteger(row.token_cache_read)),
      tokenCacheWrite: Math.max(0, asInteger(row.token_cache_write)),
    }))
    .filter(stat => stat.tokenInput + stat.tokenOutput + stat.tokenCacheRead + stat.tokenCacheWrite > 0)
    .sort((a, b) =>
      (b.tokenInput + b.tokenOutput) - (a.tokenInput + a.tokenOutput)
      || a.adapterId.localeCompare(b.adapterId)
      || a.model.localeCompare(b.model))
}

// Account-level: ignores pet and project filters.
export function readUsageBlocks({ database, now: clock, timezoneOffsetMinutes }: QueryDependencies): HistoryUsageBlock[] {
  const now = clock()
  const rows = database.prepare(`
    SELECT adapter_id, occurred_at, token_input, token_output, token_cache_read, token_cache_write
    FROM events
    WHERE type = 'agent.token_usage' AND occurred_at BETWEEN ? AND ?
    ORDER BY occurred_at DESC
    LIMIT ?
  `).all(now - USAGE_BLOCK_LOOKBACK_MS, now, MAX_USAGE_BLOCK_ROWS)
  const entries: UsageBlockEntry[] = rows.map(row => ({
    adapterId: safeText(row.adapter_id, 'unknown'),
    occurredAt: asInteger(row.occurred_at),
    tokenInput: Math.max(0, asInteger(row.token_input)),
    tokenOutput: Math.max(0, asInteger(row.token_output)),
    tokenCacheRead: Math.max(0, asInteger(row.token_cache_read)),
    tokenCacheWrite: Math.max(0, asInteger(row.token_cache_write)),
  }))
  // Newest-first so the row cap drops the oldest rows; latestUsageBlocks re-sorts.
  return latestUsageBlocks(entries, timezoneOffsetMinutes).filter(block => now - block.lastActivityAt < USAGE_BLOCK_MS)
}

// Validated here as well as in IPC so a direct caller cannot pass an unbounded limit or a raw fragment.
export function readSessionPage(deps: QueryDependencies, petId: string, input: unknown): HistorySessionPage {
  const { database, searchIndex } = deps
  const now = deps.now()
  const query = normalizeSessionQuery(input, now)
  const matchedIds = searchIndex.match(query.search)
  if (matchedIds && matchedIds.length === 0) return { items: [], nextCursor: null }
  const { sql, params } = buildSessionListQuery(safePetId(petId), query, now, query.limit + 1, matchedIds ?? undefined)
  // The SQL text comes from a finite set of clause combinations, so the statement cache stays bounded.
  const rows = database.prepare(sql).all(...params)
  const hasMore = rows.length > query.limit
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows
  const items = mapSessionRows(database, pageRows, now)
  const last = items.at(-1)
  return {
    items,
    nextCursor: hasMore && last ? { lastSeenAt: last.lastSeenAt, id: last.id } : null,
  }
}

export function readSessionDetail({ database, now }: QueryDependencies, petId: string, sessionId: string): HistorySessionDetail | null {
  const row = database.prepare(`SELECT ${SESSION_LIST_COLUMNS} FROM sessions WHERE session_pk = ? AND pet_id = ?`)
    .get(sessionId, safePetId(petId))
  if (!row) return null
  const [session] = mapSessionRows(database, [row], now())
  const rows = database.prepare(`
    SELECT seq, occurred_at, state, tool_name FROM session_timeline
    WHERE session_pk = ? ORDER BY seq DESC LIMIT ?
  `).all(sessionId, HISTORY_SESSION_TIMELINE_MAX)
  // seq starts at 0, so an oldest returned row past 0 means older entries were trimmed.
  const truncated = rows.length > 0 && asInteger(rows[rows.length - 1]!.seq) > 0
  const timeline: HistorySessionTimelineEntry[] = rows
    .reverse()
    .map(entry => {
      const state = String(entry.state) as AgentState
      const toolName = sanitizeToolName(entry.tool_name)
      return {
        occurredAt: Math.max(0, asInteger(entry.occurred_at)),
        state,
        ...(toolName ? { toolName } : {}),
      }
    })
  return { session: session!, timeline, truncated }
}

function mapSessionRows(database: SqliteStore, rows: readonly SqliteRow[], now: number): HistorySessionListItem[] {
  const keys = [...new Set(rows.map(row => safeText(row.usage_key)).filter(Boolean))]
  const usage = keys.length > 0
    ? foldSessionUsage(database.prepare(`
        SELECT usage_key, model, token_input, token_output, token_cache_read, token_cache_write
        FROM session_model_usage WHERE usage_key IN (SELECT value FROM json_each(?))
      `).all(JSON.stringify(keys)))
    : new Map()
  return rows.map(row => mapSessionRow(row, usage.get(safeText(row.usage_key)), now))
}

export function readExport(
  deps: QueryDependencies,
  petId: string,
  projectId: string | undefined,
  rangeDays: number,
  growth: unknown,
): HistoryExport {
  const exportedAt = deps.now()
  const span = HISTORY_RANGES.includes(rangeDays) ? rangeDays : 7
  const sessions = exportSessions(deps, petId, projectId, exportedAt - span * DAY_MS)
  return {
    schemaVersion: 1,
    exportedAt,
    summary: readSummary(deps, petId, projectId, rangeDays),
    meta: {
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown',
      generatedAtLocal: `${deps.localDate(exportedAt)} ${new Date(exportedAt).toTimeString().slice(0, 8)}`,
      tokenBasis: 'tokenInput = fresh input only; tokenCacheRead/tokenCacheWrite are prompt-cache tokens counted separately; tokenOutput = output',
      dayDefinition: 'A day is the local calendar date (in the time zone above) of the event time',
    },
    ...(growth === undefined ? {} : { growth }),
    sessions: sessions.items,
    sessionsTruncated: sessions.truncated,
  }
}

// The export never carried project names (only fingerprints), so the workspace label is blanked to keep that contract.
function exportSessions(deps: QueryDependencies, petId: string, projectId: string | undefined, from: number): { items: HistorySessionListItem[]; truncated: boolean } {
  const items: HistorySessionListItem[] = []
  let cursor: HistorySessionQuery['cursor']
  for (;;) {
    const page = readSessionPage(deps, petId, { projectId, from, limit: 50, cursor })
    for (const item of page.items) items.push({ ...item, projectLabel: '' })
    if (!page.nextCursor) return { items, truncated: false }
    if (items.length >= MAX_EXPORT_SESSIONS) return { items: items.slice(0, MAX_EXPORT_SESSIONS), truncated: true }
    cursor = page.nextCursor
  }
}

function emptyDaily(localDate: string): HistoryDailyStat {
  return {
    localDate,
    sessionsCompleted: 0,
    sessionsFailed: 0,
    activeMs: 0,
    tokenInput: 0,
    tokenOutput: 0,
    tokenCacheRead: 0,
    tokenCacheWrite: 0,
    tokenQuality: 'none',
  }
}

function dailyStat(localDate: string, row?: SqliteRow): HistoryDailyStat {
  return {
    localDate,
    sessionsCompleted: Math.max(0, asInteger(row?.sessions_completed)),
    sessionsFailed: Math.max(0, asInteger(row?.sessions_failed)),
    activeMs: Math.max(0, asInteger(row?.active_ms)),
    tokenInput: Math.max(0, asInteger(row?.token_input)),
    tokenOutput: Math.max(0, asInteger(row?.token_output)),
    tokenCacheRead: Math.max(0, asInteger(row?.token_cache_read)),
    tokenCacheWrite: Math.max(0, asInteger(row?.token_cache_write)),
    tokenQuality: isTokenQuality(row?.token_quality) ? row!.token_quality as HistoryTokenQuality : 'none',
  }
}

function addDaily(left: HistoryDailyStat, right: HistoryDailyStat): HistoryDailyStat {
  return {
    localDate: left.localDate,
    sessionsCompleted: left.sessionsCompleted + right.sessionsCompleted,
    sessionsFailed: left.sessionsFailed + right.sessionsFailed,
    activeMs: left.activeMs + right.activeMs,
    tokenInput: left.tokenInput + right.tokenInput,
    tokenOutput: left.tokenOutput + right.tokenOutput,
    tokenCacheRead: left.tokenCacheRead + right.tokenCacheRead,
    tokenCacheWrite: left.tokenCacheWrite + right.tokenCacheWrite,
    tokenQuality: mergeTokenQuality(left.tokenQuality, right.tokenQuality),
  }
}
