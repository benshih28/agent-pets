// 事實 → daily_stats／daily_model_stats／session_model_usage。增量寫入與整批重建共用同一組 upsert。
import type { HistoryTokenQuality } from '#shared/types/history.ts'
import { isProjectId } from '#shared/types/id-patterns.ts'
import type { AchievementCompletedSessionFact } from '../achievements/rules.ts'
import { asInteger, type SqliteStore } from '../storage/sqlite.ts'
import { LOCAL_USAGE_PET_ID, digest, mergeTokenQuality, safePetId, safeText } from './values.ts'

const COMPLETED_SESSION_PAGE_ROWS = 5000

export interface DailyKey {
  localDate: string
  petId: string
  projectId: string
  adapterId: string
}

export interface TokenCounts {
  tokenInput: number
  tokenOutput: number
  tokenCacheRead: number
  tokenCacheWrite: number
}

export interface DailyFact extends DailyKey, TokenCounts {
  completed: number
  failed: number
  activeMs: number
  tokenQuality: HistoryTokenQuality
}

export interface ModelFact extends TokenCounts {
  localDate: string
  projectId: string
  adapterId: string
  model: string
}

export interface SessionUsageFact extends TokenCounts {
  usageKey: string
  model: string
  lastAt: number
}

/** 一筆用量（或更正）的事實：同時寫入三張統計表。 */
export interface TokenFact extends DailyFact {
  model: string
  usageKey: string | null
  occurredAt: number
}

function hasNoTokens(fact: TokenCounts): boolean {
  return fact.tokenInput === 0 && fact.tokenOutput === 0 && fact.tokenCacheRead === 0 && fact.tokenCacheWrite === 0
}

// The insert branch clamps negative corrections to 0; the update branch applies the raw delta with a MAX(0, ...) floor.
function upsertDaily(database: SqliteStore, fact: DailyFact): void {
  database.prepare(`
    INSERT INTO daily_stats(
      local_date, pet_id, project_id, adapter_id, sessions_completed, sessions_failed,
      active_ms, token_input, token_output, token_cache_read, token_cache_write, token_quality
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(local_date, pet_id, project_id, adapter_id) DO UPDATE SET
      sessions_completed = MAX(0, sessions_completed + ?),
      sessions_failed = MAX(0, sessions_failed + ?),
      active_ms = MAX(0, active_ms + ?),
      token_input = MAX(0, token_input + ?),
      token_output = MAX(0, token_output + ?),
      token_cache_read = MAX(0, token_cache_read + ?),
      token_cache_write = MAX(0, token_cache_write + ?),
      token_quality = CASE
        WHEN token_quality = 'exact' OR excluded.token_quality = 'exact' THEN 'exact'
        WHEN token_quality = 'estimated' OR excluded.token_quality = 'estimated' THEN 'estimated'
        ELSE 'none' END
  `).run(
    fact.localDate,
    fact.petId,
    fact.projectId,
    fact.adapterId,
    fact.completed,
    fact.failed,
    Math.max(0, fact.activeMs),
    Math.max(0, fact.tokenInput),
    Math.max(0, fact.tokenOutput),
    Math.max(0, fact.tokenCacheRead),
    Math.max(0, fact.tokenCacheWrite),
    fact.tokenQuality,
    fact.completed,
    fact.failed,
    fact.activeMs,
    fact.tokenInput,
    fact.tokenOutput,
    fact.tokenCacheRead,
    fact.tokenCacheWrite,
  )
}

function upsertModel(database: SqliteStore, fact: ModelFact): void {
  database.prepare(`
    INSERT INTO daily_model_stats(
      local_date, project_id, adapter_id, model, token_input, token_output, token_cache_read, token_cache_write
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(local_date, project_id, adapter_id, model) DO UPDATE SET
      token_input = MAX(0, token_input + ?),
      token_output = MAX(0, token_output + ?),
      token_cache_read = MAX(0, token_cache_read + ?),
      token_cache_write = MAX(0, token_cache_write + ?)
  `).run(
    fact.localDate, fact.projectId, fact.adapterId, fact.model,
    Math.max(0, fact.tokenInput), Math.max(0, fact.tokenOutput),
    Math.max(0, fact.tokenCacheRead), Math.max(0, fact.tokenCacheWrite),
    fact.tokenInput, fact.tokenOutput, fact.tokenCacheRead, fact.tokenCacheWrite,
  )
}

function upsertSessionUsage(database: SqliteStore, fact: SessionUsageFact): void {
  database.prepare(`
    INSERT INTO session_model_usage(
      usage_key, model, last_at, token_input, token_output, token_cache_read, token_cache_write
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(usage_key, model) DO UPDATE SET
      last_at = MAX(last_at, excluded.last_at),
      token_input = MAX(0, token_input + ?),
      token_output = MAX(0, token_output + ?),
      token_cache_read = MAX(0, token_cache_read + ?),
      token_cache_write = MAX(0, token_cache_write + ?)
  `).run(
    fact.usageKey, fact.model, Math.max(0, fact.lastAt),
    Math.max(0, fact.tokenInput), Math.max(0, fact.tokenOutput),
    Math.max(0, fact.tokenCacheRead), Math.max(0, fact.tokenCacheWrite),
    fact.tokenInput, fact.tokenOutput, fact.tokenCacheRead, fact.tokenCacheWrite,
  )
}

/** 增量事實的去處：直接寫入，或先在記憶體累加再一次寫入。 */
export interface AggregateSink {
  daily(fact: DailyFact): void
  model(fact: ModelFact): void
  sessionUsage(fact: SessionUsageFact): void
}

const isEmptyDaily = (fact: DailyFact): boolean =>
  fact.completed === 0 && fact.failed === 0 && fact.activeMs === 0 && hasNoTokens(fact) && fact.tokenQuality === 'none'

export function directSink(database: SqliteStore): AggregateSink {
  return {
    daily: fact => { if (!isEmptyDaily(fact)) upsertDaily(database, fact) },
    model: fact => { if (!hasNoTokens(fact)) upsertModel(database, fact) },
    sessionUsage: fact => { if (!hasNoTokens(fact)) upsertSessionUsage(database, fact) },
  }
}

function addCounts(into: TokenCounts, from: TokenCounts): void {
  into.tokenInput += from.tokenInput
  into.tokenOutput += from.tokenOutput
  into.tokenCacheRead += from.tokenCacheRead
  into.tokenCacheWrite += from.tokenCacheWrite
}

/**
 * 同一鍵的用量先相加，每個鍵只寫一次：成本從 O(紀錄數) 次 upsert 降到 O(相異鍵數)。
 * 只收 token 事實（completed = failed = 0）。
 */
export function batchSink(database: SqliteStore): AggregateSink & { flush(): void } {
  const daily = new Map<string, DailyFact>()
  const models = new Map<string, ModelFact>()
  const usage = new Map<string, SessionUsageFact>()
  return {
    daily(fact) {
      if (isEmptyDaily(fact)) return
      const key = `${fact.localDate}\u0000${fact.petId}\u0000${fact.projectId}\u0000${fact.adapterId}`
      const entry = daily.get(key)
      if (!entry) { daily.set(key, { ...fact }); return }
      entry.activeMs += fact.activeMs
      addCounts(entry, fact)
      entry.tokenQuality = mergeTokenQuality(entry.tokenQuality, fact.tokenQuality)
    },
    model(fact) {
      if (hasNoTokens(fact)) return
      const key = `${fact.localDate}\u0000${fact.projectId}\u0000${fact.adapterId}\u0000${fact.model}`
      const entry = models.get(key)
      if (entry) addCounts(entry, fact)
      else models.set(key, { ...fact })
    },
    sessionUsage(fact) {
      if (hasNoTokens(fact)) return
      const key = `${fact.usageKey}\u0000${fact.model}`
      const entry = usage.get(key)
      if (!entry) { usage.set(key, { ...fact, lastAt: Math.max(0, fact.lastAt) }); return }
      entry.lastAt = Math.max(entry.lastAt, fact.lastAt)
      addCounts(entry, fact)
    },
    flush() {
      const direct = directSink(database)
      for (const entry of daily.values()) direct.daily(entry)
      for (const entry of models.values()) direct.model(entry)
      for (const entry of usage.values()) direct.sessionUsage(entry)
    },
  }
}

export function applyTokenFact(sink: AggregateSink, fact: TokenFact): void {
  sink.model(fact)
  if (fact.usageKey) {
    sink.sessionUsage({
      usageKey: fact.usageKey,
      model: fact.model,
      lastAt: fact.occurredAt,
      tokenInput: fact.tokenInput,
      tokenOutput: fact.tokenOutput,
      tokenCacheRead: fact.tokenCacheRead,
      tokenCacheWrite: fact.tokenCacheWrite,
    })
  }
  sink.daily(fact)
}

export function retractFailure(database: SqliteStore, key: DailyKey): void {
  database.prepare(`
    UPDATE daily_stats
    SET sessions_failed = MAX(0, sessions_failed - 1)
    WHERE local_date = ? AND pet_id = ? AND project_id = ? AND adapter_id = ?
  `).run(key.localDate, key.petId, key.projectId, key.adapterId)
}

/**
 * 依 (occurred_at, event_id) 做 keyset 分頁；同一 pet／來源／session／專案只回第一次成功。
 * `projectKey` 是事件列原本的專案鍵：只有專案名稱時是名稱的雜湊，不是正式的 projectId，所以不放進成就事實。
 */
export function forEachCompletedSession(
  database: SqliteStore,
  sinceMs: number,
  visit: (fact: AchievementCompletedSessionFact, projectKey: string) => void,
): void {
  const seen = new Set<string>()
  // keyset 分頁；event_id 是非空主鍵，所以空字串排在同一毫秒的所有事件之前。
  let afterAt = Math.max(0, Math.floor(sinceMs))
  let afterId = ''
  const page = database.prepare(`
    SELECT event_id, adapter_id, agent_id, session_id, project_id, pet_id, occurred_at
    FROM events
    WHERE state = 'success' AND session_id IS NOT NULL AND (occurred_at, event_id) > (?, ?)
    ORDER BY occurred_at ASC, event_id ASC
    LIMIT ?
  `)
  for (;;) {
    const rows = page.all(afterAt, afterId, COMPLETED_SESSION_PAGE_ROWS)
    for (const row of rows) {
      const adapterId = safeText(row.adapter_id)
      const source = safeText(row.agent_id)
      const sessionId = safeText(row.session_id)
      const projectId = safeText(row.project_id)
      if (!adapterId || !source || !sessionId) continue
      const petId = safePetId(typeof row.pet_id === 'string' ? row.pet_id : undefined)
      const identity = digest(`${petId}:${source}:${sessionId}:${projectId}`)
      if (seen.has(identity)) continue
      seen.add(identity)
      visit({
        petId,
        source,
        sessionId,
        ...(isProjectId(projectId) ? { projectId } : {}),
        adapterId,
        completedAt: Math.max(0, asInteger(row.occurred_at)),
      }, projectId)
    }
    if (rows.length < COMPLETED_SESSION_PAGE_ROWS) return
    const last = rows[rows.length - 1]!
    afterAt = asInteger(last.occurred_at)
    afterId = String(last.event_id)
  }
}

// 以下重建刻意不略過全為 0 的群組：migration 一向會寫出這些列。
export function rebuildEventDailyStats(database: SqliteStore): void {
  const groups = database.prepare(`
    SELECT local_date, pet_id, project_id, COALESCE(NULLIF(adapter_id, ''), 'unknown') AS adapter,
           SUM(MAX(0, active_delta_ms)) AS active_ms,
           SUM(MAX(0, COALESCE(token_input, 0))) AS token_input,
           SUM(MAX(0, COALESCE(token_output, 0))) AS token_output,
           SUM(MAX(0, COALESCE(token_cache_read, 0))) AS token_cache_read,
           SUM(MAX(0, COALESCE(token_cache_write, 0))) AS token_cache_write,
           CASE WHEN SUM(token_quality = 'exact') > 0 THEN 'exact'
                WHEN SUM(token_quality = 'estimated') > 0 THEN 'estimated'
                ELSE 'none' END AS token_quality
    FROM events
    GROUP BY local_date, pet_id, project_id, adapter
  `).all()
  for (const row of groups) {
    upsertDaily(database, {
      localDate: row.local_date as string,
      petId: row.pet_id as string,
      projectId: row.project_id as string,
      adapterId: row.adapter as string,
      completed: 0,
      failed: 0,
      activeMs: Number(row.active_ms),
      tokenInput: Number(row.token_input),
      tokenOutput: Number(row.token_output),
      tokenCacheRead: Number(row.token_cache_read),
      tokenCacheWrite: Number(row.token_cache_write),
      tokenQuality: row.token_quality as HistoryTokenQuality,
    })
  }
}

const TOKEN_SUMS = `
  SUM(MAX(0, COALESCE(token_input, 0))) AS token_input,
  SUM(MAX(0, COALESCE(token_output, 0))) AS token_output,
  SUM(MAX(0, COALESCE(token_cache_read, 0))) AS token_cache_read,
  SUM(MAX(0, COALESCE(token_cache_write, 0))) AS token_cache_write
`

function tokenSums(row: Record<string, unknown>): TokenCounts {
  return {
    tokenInput: Number(row.token_input),
    tokenOutput: Number(row.token_output),
    tokenCacheRead: Number(row.token_cache_read),
    tokenCacheWrite: Number(row.token_cache_write),
  }
}

export function rebuildModelStats(database: SqliteStore): void {
  const groups = database.prepare(`
    SELECT local_date, project_id, adapter_id, token_model, ${TOKEN_SUMS}
    FROM events
    WHERE type = 'agent.token_usage' AND pet_id = '${LOCAL_USAGE_PET_ID}'
    GROUP BY local_date, project_id, adapter_id, token_model
  `).all()
  for (const row of groups) {
    upsertModel(database, {
      localDate: row.local_date as string,
      projectId: row.project_id as string,
      adapterId: row.adapter_id as string,
      model: row.token_model as string,
      ...tokenSums(row),
    })
  }
}

/** 呼叫端要先清空 session_model_usage。 */
export function rebuildSessionUsage(database: SqliteStore): void {
  const groups = database.prepare(`
    SELECT session_id, token_model, MAX(occurred_at) AS last_at, ${TOKEN_SUMS}
    FROM events
    WHERE type = 'agent.token_usage' AND session_id IS NOT NULL AND session_id != ''
    GROUP BY session_id, token_model
  `).all()
  for (const row of groups) {
    upsertSessionUsage(database, {
      usageKey: row.session_id as string,
      model: row.token_model as string,
      lastAt: Number(row.last_at),
      ...tokenSums(row),
    })
  }
}

export function rebuildSessionCompletions(database: SqliteStore, localDate: (timestamp: number) => string): void {
  const counts = new Map<string, DailyFact>()
  const add = (key: DailyKey, kind: 'completed' | 'failed'): void => {
    const id = `${key.localDate}\u0000${key.petId}\u0000${key.projectId}\u0000${key.adapterId}`
    let entry = counts.get(id)
    if (!entry) {
      entry = {
        ...key, completed: 0, failed: 0, activeMs: 0,
        tokenInput: 0, tokenOutput: 0, tokenCacheRead: 0, tokenCacheWrite: 0, tokenQuality: 'none',
      }
      counts.set(id, entry)
    }
    entry[kind] += 1
  }
  forEachCompletedSession(database, 0, (fact, projectKey) => {
    add({
      localDate: localDate(fact.completedAt),
      petId: fact.petId,
      projectId: projectKey,
      adapterId: fact.adapterId,
    }, 'completed')
  })
  const rows = database.prepare(`
    SELECT pet_id, project_id, adapter_id, ended_at
    FROM sessions
    WHERE ended_at IS NOT NULL AND terminal_state = 'error'
  `).all()
  for (const row of rows) {
    add({
      localDate: localDate(Math.max(0, asInteger(row.ended_at))),
      petId: safePetId(typeof row.pet_id === 'string' ? row.pet_id : undefined),
      projectId: safeText(row.project_id),
      adapterId: safeText(row.adapter_id, 'unknown'),
    }, 'failed')
  }
  for (const fact of counts.values()) upsertDaily(database, fact)
}

export function rebuildDailyStats(database: SqliteStore, localDate: (timestamp: number) => string): void {
  database.transaction(() => {
    database.exec('DELETE FROM daily_stats; DELETE FROM daily_model_stats;')
    rebuildEventDailyStats(database)
    rebuildModelStats(database)
    rebuildSessionCompletions(database, localDate)
  })
}
