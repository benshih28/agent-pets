// 純函式：前一個 session 狀態 + 事件 → 新狀態 + 統計事實。不碰 SQLite。
import { AGENT_STATE_POLICY, AGENT_STATES, type AgentState, type AgentStateHistoryOutcome, type AgentStatusEvent, isIntegrationTestEvent, isRunningState } from '#shared/types/agent.ts'
import { HISTORY_TERMINAL_STATES, type HistoryTokenQuality, type HistoryTokenUsageRecord } from '#shared/types/history.ts'
import { isOpaqueId256, isProjectId } from '#shared/types/id-patterns.ts'
import { sessionScopes } from '#shared/utils/session-key.ts'
import { MAX_SESSION_ID_LENGTH } from '../event-normalizer.ts'
import { MAX_ACTIVE_GAP_MS } from '../progression/rules.ts'
import type { DailyFact, DailyKey, TokenFact } from './aggregates.ts'
import {
  LOCAL_USAGE_PET_ID,
  digest,
  eventTokenUsage,
  historySessionPk,
  isHeartbeatEvent,
  mergeTokenQuality,
  safeCount,
  safeModelId,
  safePetId,
  safeText,
  sanitizeProjectLabel,
  sanitizeToolName,
} from './values.ts'

export type StoredSessionFinalState = 'success' | 'error' | 'cancelled' | 'open'

/** 電腦睡眠、App 關閉等會讓單次等待變得極長，所以要截斷。 */
const MAX_PERMISSION_WAIT_MS = 6 * 60 * 60 * 1000

// 結局描述最近一輪：Claude Code 與 Codex 每輪結束都送 success／error，新提示又讓同一個 session 再度進行，
// 所以工作中或等待中的狀態會重新開啟 session，idle 則保留這一輪的結局；離線只取消還沒結束的那一輪。
const HISTORY_OUTCOME_BY_STATE: ReadonlyMap<string, AgentStateHistoryOutcome> = new Map(
  AGENT_STATES.map(state => [state, AGENT_STATE_POLICY[state].historyOutcome]),
)

export function nextFinalState(
  previous: StoredSessionFinalState | null,
  state: AgentState,
): StoredSessionFinalState {
  const outcome = HISTORY_OUTCOME_BY_STATE.get(state) ?? 'keep'
  if (outcome === 'keep') return previous ?? 'open'
  return outcome === 'cancelled' && previous && previous !== 'open' ? previous : outcome
}

/** sessions 列中推進狀態需要的部分。 */
export interface SessionState {
  adapterId: string
  petId: string
  projectId: string
  endedAt: number | null
  terminalState: AgentState | null
  activeMs: number
  tokenInput: number
  tokenOutput: number
  tokenQuality: HistoryTokenQuality
  lastState: AgentState
  lastSeenAt: number
  rowid: number
  projectLabel: string
  finalState: StoredSessionFinalState
  lastTool: string
  toolRuns: number
  permissionWaits: number
  permissionWaitMs: number
  stateSince: number
  timelineCount: number
}

export interface NormalizedEvent {
  petId: string
  adapterId: string
  agentId: string
  externalId: string
  projectId: string
  /** sessions 列可能的鍵，見 sessionScopes。 */
  sessionPks: readonly string[]
  occurredAt: number
  receivedAt: number
  state: AgentState
  usage: ReturnType<typeof eventTokenUsage>
  eventId: string
  sourceEventId: string | null
  localDate: string
  isHeartbeat: boolean
  toolName: string
  project: string | undefined
}

export function normalizeEvent(
  event: AgentStatusEvent,
  petId: string,
  receivedAt: number,
  now: () => number,
  localDate: (timestamp: number) => string,
): NormalizedEvent | null {
  if (isIntegrationTestEvent(event)) return null
  const adapterId = isOpaqueId256(event.adapterId) ? event.adapterId : 'generic-http'
  const agentId = safeText(event.source, 'unknown')
  const externalId = safeText(event.sessionId).slice(0, MAX_SESSION_ID_LENGTH)
  if (!externalId) return null
  const projectId = isProjectId(event.projectId)
    ? event.projectId
    : event.project ? digest(event.project) : ''
  const occurredAt = Number.isFinite(event.timestamp) ? Math.min(event.timestamp, receivedAt) : receivedAt
  const state = event.state
  const usage = eventTokenUsage(event)
  const sourceEventId = typeof event.sourceEventId === 'string' ? safeText(event.sourceEventId) : null
  return {
    petId: safePetId(petId),
    adapterId,
    agentId,
    externalId,
    projectId,
    sessionPks: sessionScopes(externalId, projectId, '').map(scope => historySessionPk(adapterId, agentId, externalId, scope)),
    occurredAt,
    receivedAt: Number.isFinite(receivedAt) ? receivedAt : now(),
    state,
    usage,
    eventId: isOpaqueId256(event.eventId)
      ? event.eventId
      : digest(`${adapterId}:${agentId}:${externalId}:${state}:${occurredAt}:${projectId}:${event.originalEvent ?? ''}`),
    sourceEventId,
    localDate: localDate(occurredAt),
    isHeartbeat: isHeartbeatEvent(event),
    toolName: state === 'tool-running' ? sanitizeToolName(event.toolName) : '',
    project: event.project,
  }
}

export interface EventReduction {
  activeDeltaMs: number
  /** 寫進事件列、也計入 daily_stats 的完成／失敗。 */
  completionKind: 'success' | 'error' | null
  session: {
    /** 這個事件讓 session 進入終止狀態時才非 null；null 代表保留原值。 */
    terminalTransition: 'success' | 'error' | null
    activeMs: number
    tokenInput: number
    tokenOutput: number
    tokenQuality: HistoryTokenQuality
    finalState: StoredSessionFinalState
    lastTool: string
    toolRuns: number
    permissionWaits: number
    permissionWaitMs: number
    stateSince: number
    timelineCount: number
    projectLabel: string
  }
  timelineSeq: number | null
  /** 先前記為失敗的 session 後來成功：要從原本那天扣回一次失敗。 */
  retractedFailure: DailyKey | null
  daily: DailyFact
}

/** 回傳 null 代表過時的心跳，什麼都不寫。 */
export function reduceEvent(
  previous: SessionState | null,
  input: NormalizedEvent,
  successAlreadyRecorded: boolean,
  localDate: (timestamp: number) => string,
): EventReduction | null {
  const { state, occurredAt, usage, toolName } = input
  if (input.isHeartbeat && previous && occurredAt <= previous.lastSeenAt) return null
  const completionKind = state === 'success' || state === 'error' ? state : null
  // A later success is the durable outcome; later terminal noise cannot demote or recount the session.
  const terminalTransition = completionKind === 'success'
    ? previous?.terminalState === 'success' ? null : 'success'
    : completionKind === 'error' && !previous?.terminalState ? 'error' : null
  const aggregateTransition = completionKind === 'success'
    ? successAlreadyRecorded ? null : 'success'
    : terminalTransition
  const activeDeltaMs = previous && isRunningState(previous.lastState) && occurredAt > previous.lastSeenAt
    ? Math.min(occurredAt - previous.lastSeenAt, MAX_ACTIVE_GAP_MS)
    : 0

  const transition = !previous
    || previous.lastState !== state
    || (state === 'tool-running' && toolName !== '' && toolName !== previous.lastTool)
  const leftPermission = transition && previous?.lastState === 'waiting-permission' && state !== 'waiting-permission'
  const waitStartedAt = previous?.stateSince ?? 0
  const waitedMs = leftPermission && waitStartedAt > 0
    ? Math.min(MAX_PERMISSION_WAIT_MS, Math.max(0, occurredAt - waitStartedAt))
    : 0
  const timelineCount = (previous?.timelineCount ?? 0) + (transition ? 1 : 0)

  return {
    activeDeltaMs,
    completionKind: aggregateTransition,
    session: {
      terminalTransition,
      activeMs: (previous?.activeMs ?? 0) + activeDeltaMs,
      tokenInput: (previous?.tokenInput ?? 0) + (usage.input ?? 0),
      tokenOutput: (previous?.tokenOutput ?? 0) + (usage.output ?? 0),
      tokenQuality: mergeTokenQuality(previous?.tokenQuality ?? 'none', usage.quality),
      // A late, out-of-order event must not overwrite the latest turn's outcome.
      finalState: previous && occurredAt < previous.lastSeenAt
        ? previous.finalState
        : nextFinalState(previous?.finalState ?? null, state),
      lastTool: state === 'tool-running' ? (toolName || previous?.lastTool || '') : '',
      toolRuns: (previous?.toolRuns ?? 0) + (transition && state === 'tool-running' ? 1 : 0),
      permissionWaits: (previous?.permissionWaits ?? 0) + (transition && state === 'waiting-permission' ? 1 : 0),
      permissionWaitMs: (previous?.permissionWaitMs ?? 0) + waitedMs,
      stateSince: transition ? occurredAt : previous?.stateSince ?? occurredAt,
      timelineCount,
      projectLabel: sanitizeProjectLabel(input.project) || previous?.projectLabel || '',
    },
    timelineSeq: transition ? timelineCount - 1 : null,
    retractedFailure: previous?.terminalState === 'error' && terminalTransition === 'success' && previous.endedAt !== null
      ? {
          localDate: localDate(previous.endedAt),
          petId: previous.petId,
          projectId: previous.projectId,
          adapterId: previous.adapterId,
        }
      : null,
    daily: {
      localDate: input.localDate,
      petId: input.petId,
      projectId: input.projectId,
      adapterId: input.adapterId,
      completed: aggregateTransition === 'success' ? 1 : 0,
      failed: aggregateTransition === 'error' ? 1 : 0,
      activeMs: activeDeltaMs,
      tokenInput: usage.input ?? 0,
      tokenOutput: usage.output ?? 0,
      tokenCacheRead: 0,
      tokenCacheWrite: 0,
      tokenQuality: usage.quality,
    },
  }
}

export function isTerminalState(value: unknown): value is AgentState {
  return HISTORY_TERMINAL_STATES.has(value as AgentState)
}

/** 一筆本機紀錄用量；同時是 events 列的內容。 */
export interface UsageRecord {
  adapterId: string
  agentId: string
  sourceEventId: string
  eventId: string
  sessionId: string | null
  localDate: string
  projectId: string
  occurredAt: number
  receivedAt: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  quality: HistoryTokenQuality
  model: string
}

export type StoredUsage = Pick<UsageRecord,
  'sessionId' | 'localDate' | 'projectId' | 'occurredAt' | 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'quality' | 'model'>

export function normalizeUsageRecord(
  record: HistoryTokenUsageRecord,
  receivedAt: number,
  now: () => number,
  localDate: (timestamp: number) => string,
): UsageRecord | null {
  const adapterId = isOpaqueId256(record.adapterId) ? record.adapterId : ''
  const agentId = safeText(record.agentId, 'unknown')
  const sourceEventId = safeText(record.sourceEventId)
  if (!adapterId || !agentId || !sourceEventId) return null
  const input = safeCount(record.input) ?? 0
  const output = safeCount(record.output) ?? 0
  const cacheRead = safeCount(record.cacheRead) ?? 0
  const cacheWrite = safeCount(record.cacheWrite) ?? 0
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null
  if (record.quality !== 'exact' && record.quality !== 'estimated') return null
  const safeReceivedAt = Number.isFinite(receivedAt) ? receivedAt : now()
  // 不壓到現在：匯入界線比的是原始時間，兩邊不同的話，到期清理後會再算一次。
  const occurredAt = Number.isFinite(record.occurredAt) ? record.occurredAt : safeReceivedAt
  return {
    adapterId,
    agentId,
    sourceEventId,
    eventId: digest(`local-usage:${adapterId}:${sourceEventId}`),
    sessionId: typeof record.sessionId === 'string' && record.sessionId.length > 0
      ? digest(`${adapterId}:${agentId}:${record.sessionId}`)
      : null,
    localDate: localDate(occurredAt),
    projectId: isProjectId(record.projectId) ? record.projectId : '',
    occurredAt,
    receivedAt: safeReceivedAt,
    input,
    output,
    cacheRead,
    cacheWrite,
    quality: record.quality,
    model: safeModelId(record.model),
  }
}

export interface UsageReduction {
  /** 寫回事件列的模型；部分重讀得到的未知模型不能蓋掉已知的。 */
  model: string
  /** 更正＝先扣掉舊值再加上新值。 */
  facts: TokenFact[]
}

/** 回傳 null 代表重讀到一模一樣的紀錄。 */
export function reduceUsage(previous: StoredUsage | null, next: UsageRecord): UsageReduction | null {
  if (
    previous
    && previous.input === next.input
    && previous.output === next.output
    && previous.cacheRead === next.cacheRead
    && previous.cacheWrite === next.cacheWrite
    && previous.localDate === next.localDate
    && previous.projectId === next.projectId
    && previous.occurredAt === next.occurredAt
    && previous.quality === next.quality
    && previous.sessionId === next.sessionId
    && (previous.model === next.model || next.model === '')
  ) return null
  const model = next.model || previous?.model || ''
  const fact = (usage: StoredUsage, sign: 1 | -1, factModel: string, tokenQuality: HistoryTokenQuality): TokenFact => ({
    localDate: usage.localDate,
    petId: LOCAL_USAGE_PET_ID,
    projectId: usage.projectId,
    adapterId: next.adapterId,
    model: factModel,
    usageKey: usage.sessionId,
    occurredAt: usage.occurredAt,
    completed: 0,
    failed: 0,
    activeMs: 0,
    tokenInput: sign * usage.input,
    tokenOutput: sign * usage.output,
    tokenCacheRead: sign * usage.cacheRead,
    tokenCacheWrite: sign * usage.cacheWrite,
    tokenQuality,
  })
  const added = fact(next, 1, model, next.quality)
  return { model, facts: previous ? [fact(previous, -1, previous.model, 'none'), added] : [added] }
}
