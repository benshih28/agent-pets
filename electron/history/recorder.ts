// 去重、交易、把 reduce 算出的事實寫進資料庫。
import { isAgentState, type AgentStatusEvent, type AgentState } from '#shared/types/agent.ts'
import type { HistoryTokenUsageRecord } from '#shared/types/history.ts'
import { asInteger, changedCount, type SqliteRow, type SqliteStore } from '../storage/sqlite.ts'
import { applyTokenFact, batchSink, directSink, retractFailure, type AggregateSink } from './aggregates.ts'
import {
  isTerminalState,
  normalizeEvent,
  normalizeUsageRecord,
  reduceEvent,
  reduceUsage,
  type EventReduction,
  type NormalizedEvent,
  type SessionState,
  type StoredSessionFinalState,
  type StoredUsage,
  type UsageRecord,
} from './reduce.ts'
import type { SessionSearchIndex } from './search-index.ts'
import {
  LOCAL_USAGE_PET_ID,
  digest,
  isTokenQuality,
  localUsageKeySource,
  safeModelId,
  safePetId,
  safeText,
} from './values.ts'

export const SESSION_TIMELINE_STORED_MAX = 500
const ACTIVE_ROLLUP_STATE = 'active-rollup'
const STORED_FINAL_STATES = new Set<string>(['success', 'error', 'cancelled', 'open'])
const SESSION_COLUMNS = `
  rowid AS session_rowid, session_pk, adapter_id, project_id, pet_id,
  ended_at, terminal_state, active_ms, token_input, token_output,
  token_quality, last_state, last_seen_at, project_label, final_state,
  last_tool, tool_runs, permission_waits, permission_wait_ms, state_since, timeline_count
`

type SessionEvent = NormalizedEvent & { sessionPk: string }

export interface RecorderDependencies {
  database: SqliteStore
  searchIndex: SessionSearchIndex
  now: () => number
  localDate: (timestamp: number) => string
}

function eventType(state: AgentState): string {
  switch (state) {
    case 'success': return 'agent.session.completed'
    case 'error': return 'agent.session.failed'
    case 'offline': return 'agent.session.cancelled'
    case 'waiting-input': return 'agent.waiting_input'
    case 'waiting-permission': return 'agent.permission.requested'
    case 'tool-running': return 'agent.tool.started'
    case 'thinking': return 'agent.working'
    default: return 'agent.session.started'
  }
}

function readSession(row: SqliteRow | undefined): SessionState | null {
  if (!row || typeof row.session_pk !== 'string' || typeof row.adapter_id !== 'string') return null
  return {
    adapterId: row.adapter_id,
    projectId: safeText(row.project_id),
    petId: safePetId(typeof row.pet_id === 'string' ? row.pet_id : undefined),
    endedAt: row.ended_at === null || row.ended_at === undefined ? null : asInteger(row.ended_at),
    terminalState: isTerminalState(row.terminal_state) ? row.terminal_state : null,
    activeMs: Math.max(0, asInteger(row.active_ms)),
    tokenInput: Math.max(0, asInteger(row.token_input)),
    tokenOutput: Math.max(0, asInteger(row.token_output)),
    tokenQuality: isTokenQuality(row.token_quality) ? row.token_quality : 'none',
    lastState: isAgentState(row.last_state) ? row.last_state : 'idle',
    lastSeenAt: Math.max(0, asInteger(row.last_seen_at)),
    rowid: asInteger(row.session_rowid),
    projectLabel: safeText(row.project_label),
    finalState: STORED_FINAL_STATES.has(row.final_state as string) ? row.final_state as StoredSessionFinalState : 'open',
    lastTool: safeText(row.last_tool),
    toolRuns: Math.max(0, asInteger(row.tool_runs)),
    permissionWaits: Math.max(0, asInteger(row.permission_waits)),
    permissionWaitMs: Math.max(0, asInteger(row.permission_wait_ms)),
    stateSince: Math.max(0, asInteger(row.state_since)),
    timelineCount: Math.max(0, asInteger(row.timeline_count)),
  }
}

export class HistoryRecorder {
  private readonly deps: RecorderDependencies

  constructor(deps: RecorderDependencies) {
    this.deps = deps
  }

  /** 回傳 false 代表重複、過時或不該記錄的事件，資料庫沒有任何改動。 */
  recordEvent(event: AgentStatusEvent, petId: string, receivedAt: number): boolean {
    const { database, now, localDate } = this.deps
    const normalized = normalizeEvent(event, petId, receivedAt, now, localDate)
    if (!normalized) return false
    return database.transaction(() => {
      const { input, previous } = this.resolveSession(normalized)
      const successAlreadyRecorded = input.state === 'success' && Boolean(database.prepare(`
        SELECT event_id FROM events
        WHERE agent_id = ? AND session_id = ? AND project_id = ? AND pet_id = ? AND state = 'success'
        LIMIT 1
      `).get(input.agentId, input.externalId, input.projectId, input.petId))
      const reduction = reduceEvent(previous, input, successAlreadyRecorded, localDate)
      if (!reduction) return false
      if (!this.insertEvent(input, reduction)) return false
      this.writeSession(input, reduction, previous)
      if (reduction.timelineSeq !== null) this.appendTimeline(input, reduction.timelineSeq)
      if (reduction.retractedFailure) retractFailure(database, reduction.retractedFailure)
      directSink(database).daily(reduction.daily)
      return true
    })
  }

  // 工作階段屬於它開始時的專案：後來換了資料夾，事件與統計仍記在同一筆、同一個專案。
  private resolveSession(normalized: NormalizedEvent): { input: SessionEvent; previous: SessionState | null } {
    const select = this.deps.database.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE session_pk = ?`)
    for (const sessionPk of normalized.sessionPks) {
      const previous = readSession(select.get(sessionPk))
      if (!previous) continue
      const moved = previous.projectId !== normalized.projectId
      return {
        input: { ...normalized, sessionPk, projectId: previous.projectId, project: moved ? undefined : normalized.project },
        previous,
      }
    }
    return { input: { ...normalized, sessionPk: normalized.sessionPks[0]! }, previous: null }
  }

  private insertEvent(input: SessionEvent, reduction: EventReduction): boolean {
    const { database } = this.deps
    if (input.isHeartbeat) {
      if (reduction.activeDeltaMs > 0) {
        database.prepare(`
          INSERT INTO events(
            event_id, source_event_id, schema_version, type, trust, adapter_id, agent_id,
            session_id, project_id, pet_id, local_date, occurred_at, received_at, state,
            active_delta_ms, completion_kind, token_input, token_output, token_quality, payload_json
          ) VALUES (?, NULL, 2, 'agent.active_rollup', 'adapter_verified', ?, ?, ?, ?, ?, ?, ?, ?, '${ACTIVE_ROLLUP_STATE}',
                    ?, NULL, NULL, NULL, 'none', '{}')
          ON CONFLICT(event_id) DO UPDATE SET
            active_delta_ms = active_delta_ms + excluded.active_delta_ms,
            occurred_at = MAX(occurred_at, excluded.occurred_at),
            received_at = excluded.received_at
        `).run(
          digest(`rollup:${input.sessionPk}:${input.localDate}:${input.petId}`),
          input.adapterId,
          input.agentId,
          input.externalId,
          input.projectId,
          input.petId,
          input.localDate,
          input.occurredAt,
          input.receivedAt,
          reduction.activeDeltaMs,
        )
      }
      return true
    }
    return changedCount(database.prepare(`
      INSERT OR IGNORE INTO events(
        event_id, source_event_id, schema_version, type, trust, adapter_id, agent_id,
        session_id, project_id, pet_id, local_date, occurred_at, received_at, state,
        active_delta_ms, completion_kind, token_input, token_output, token_quality, payload_json
      ) VALUES (?, ?, 2, ?, 'adapter_verified', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.eventId,
      input.sourceEventId,
      eventType(input.state),
      input.adapterId,
      input.agentId,
      input.externalId,
      input.projectId,
      input.petId,
      input.localDate,
      input.occurredAt,
      input.receivedAt,
      input.state,
      reduction.activeDeltaMs,
      reduction.completionKind,
      input.usage.input,
      input.usage.output,
      input.usage.quality,
      JSON.stringify({ state: input.state }),
    )) > 0
  }

  private writeSession(input: SessionEvent, { session: next }: EventReduction, previous: SessionState | null): void {
    const { database, searchIndex } = this.deps
    const { sessionPk, adapterId, agentId, occurredAt, state } = input
    if (!previous) {
      const usageSource = localUsageKeySource(adapterId, input.externalId)
      const inserted = database.prepare(`
        INSERT INTO sessions(
          session_pk, adapter_id, agent_id, external_session_id, project_id, pet_id,
          started_at, ended_at, terminal_state, active_ms, token_input, token_output,
          token_quality, last_state, last_seen_at, project_label, usage_key, final_state,
          last_tool, tool_runs, permission_waits, permission_wait_ms, state_since,
          timeline_tracked, timeline_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      `).run(
        sessionPk,
        adapterId,
        agentId,
        sessionPk.slice(sessionPk.lastIndexOf(':') + 1),
        input.projectId,
        input.petId,
        occurredAt,
        next.terminalTransition ? occurredAt : null,
        next.terminalTransition,
        next.activeMs,
        next.tokenInput,
        next.tokenOutput,
        next.tokenQuality,
        state,
        occurredAt,
        next.projectLabel,
        usageSource ? digest(usageSource) : '',
        next.finalState,
        next.lastTool,
        next.toolRuns,
        next.permissionWaits,
        next.permissionWaitMs,
        next.stateSince,
        next.timelineCount,
      )
      searchIndex.write(asInteger(inserted.lastInsertRowid), sessionPk, next.projectLabel, agentId, adapterId, false)
      return
    }
    database.prepare(`
      UPDATE sessions
      SET ended_at = CASE WHEN ? IS NOT NULL THEN ? ELSE ended_at END,
          terminal_state = CASE WHEN ? IS NOT NULL THEN ? ELSE terminal_state END,
          active_ms = ?, token_input = ?, token_output = ?, token_quality = ?,
          last_state = ?, last_seen_at = MAX(last_seen_at, ?),
          final_state = ?, last_tool = ?, tool_runs = ?,
          permission_waits = ?, permission_wait_ms = ?, state_since = ?, timeline_count = ?
      WHERE session_pk = ?
    `).run(
      next.terminalTransition,
      occurredAt,
      next.terminalTransition,
      next.terminalTransition,
      next.activeMs,
      next.tokenInput,
      next.tokenOutput,
      next.tokenQuality,
      state,
      occurredAt,
      next.finalState,
      next.lastTool,
      next.toolRuns,
      next.permissionWaits,
      next.permissionWaitMs,
      next.stateSince,
      next.timelineCount,
      sessionPk,
    )
    if (next.projectLabel !== previous.projectLabel) {
      database.prepare('UPDATE sessions SET project_label = ? WHERE session_pk = ?').run(next.projectLabel, sessionPk)
      searchIndex.write(previous.rowid, sessionPk, next.projectLabel, agentId, adapterId, true)
    }
  }

  private appendTimeline({ sessionPk, occurredAt, state, toolName }: SessionEvent, seq: number): void {
    const { database } = this.deps
    database.prepare(`
      INSERT OR REPLACE INTO session_timeline(session_pk, seq, occurred_at, state, tool_name)
      VALUES (?, ?, ?, ?, ?)
    `).run(sessionPk, seq, occurredAt, state, toolName)
    if (seq >= SESSION_TIMELINE_STORED_MAX) {
      database.prepare('DELETE FROM session_timeline WHERE session_pk = ? AND seq <= ?')
        .run(sessionPk, seq - SESSION_TIMELINE_STORED_MAX)
    }
  }

  recordTokenUsage(record: HistoryTokenUsageRecord, receivedAt: number): boolean {
    return this.applyUsage(record, receivedAt, directSink(this.deps.database))
  }

  recordTokenUsageBatch(records: readonly HistoryTokenUsageRecord[], receivedAt: number): number {
    if (records.length === 0) return 0
    const { database } = this.deps
    return database.transaction(() => {
      const sink = batchSink(database)
      let imported = 0
      for (const record of records) {
        if (this.applyUsage(record, receivedAt, sink)) imported += 1
      }
      sink.flush()
      return imported
    })
  }

  private applyUsage(record: HistoryTokenUsageRecord, receivedAt: number, sink: AggregateSink): boolean {
    const { database, now, localDate } = this.deps
    const next = normalizeUsageRecord(record, receivedAt, now, localDate)
    if (!next) return false
    return database.transaction(() => {
      const existing = database.prepare(`
        SELECT event_id, local_date, project_id, token_input, token_output,
               token_cache_read, token_cache_write, token_quality, occurred_at, token_model, session_id
        FROM events WHERE adapter_id = ? AND source_event_id = ?
      `).get(next.adapterId, next.sourceEventId)
      const previous = existing ? readUsage(existing) : null
      const reduction = reduceUsage(previous, next)
      if (!reduction) return false
      if (existing) this.updateUsageEvent(existing.event_id, next, reduction.model)
      else if (!this.insertUsageEvent(next, reduction.model)) return false
      for (const fact of reduction.facts) applyTokenFact(sink, fact)
      return true
    })
  }

  private updateUsageEvent(eventId: unknown, next: UsageRecord, model: string): void {
    this.deps.database.prepare(`
      UPDATE events
      SET session_id = ?, local_date = ?, project_id = ?, occurred_at = ?, received_at = ?,
          token_input = ?, token_output = ?, token_cache_read = ?, token_cache_write = ?,
          token_quality = ?, token_model = ?
      WHERE event_id = ?
    `).run(
      next.sessionId,
      next.localDate,
      next.projectId,
      next.occurredAt,
      next.receivedAt,
      next.input,
      next.output,
      next.cacheRead,
      next.cacheWrite,
      next.quality,
      model,
      eventId,
    )
  }

  private insertUsageEvent(next: UsageRecord, model: string): boolean {
    return changedCount(this.deps.database.prepare(`
      INSERT OR IGNORE INTO events(
        event_id, source_event_id, schema_version, type, trust, adapter_id, agent_id,
        session_id, project_id, pet_id, local_date, occurred_at, received_at, state,
        active_delta_ms, completion_kind, token_input, token_output, token_cache_read,
        token_cache_write, token_quality, token_model, payload_json
      ) VALUES (?, ?, 2, 'agent.token_usage', 'local_log', ?, ?, ?, ?, ?, ?, ?, ?, 'idle', 0, NULL, ?, ?, ?, ?, ?, ?, '{}')
    `).run(
      next.eventId,
      next.sourceEventId,
      next.adapterId,
      next.agentId,
      next.sessionId,
      next.projectId,
      LOCAL_USAGE_PET_ID,
      next.localDate,
      next.occurredAt,
      next.receivedAt,
      next.input,
      next.output,
      next.cacheRead,
      next.cacheWrite,
      next.quality,
      model,
    )) > 0
  }
}

function readUsage(row: SqliteRow): StoredUsage {
  return {
    sessionId: (row.session_id ?? null) as string | null,
    localDate: safeText(row.local_date),
    projectId: safeText(row.project_id),
    occurredAt: asInteger(row.occurred_at),
    input: Math.max(0, asInteger(row.token_input)),
    output: Math.max(0, asInteger(row.token_output)),
    cacheRead: Math.max(0, asInteger(row.token_cache_read)),
    cacheWrite: Math.max(0, asInteger(row.token_cache_write)),
    quality: isTokenQuality(row.token_quality) ? row.token_quality : 'none',
    model: safeModelId(row.token_model),
  }
}
