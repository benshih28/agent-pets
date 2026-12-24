import { randomUUID } from 'node:crypto'
import {
  AGENT_STATE_POLICY,
  AGENT_STATES,
  familyOfSource,
  isIntegrationTestEvent,
  TURN_END_EVENT,
  type AgentState,
  type AgentStatusEvent,
} from '#shared/types/agent.ts'
import { PLUGIN_TURN_LIMIT, type PluginTurn, type PluginTurnOutcome, type PluginTurnResult } from '#shared/types/plugin-data.ts'
import { agentSessionKey } from '#shared/utils/session-key.ts'
import { isRecord } from '#shared/utils/value-guards.ts'

// 每個 hook 是獨立程序，回合結束後還會有遲到或重複的事件。
export const TURN_GRACE_MS = 5_000
export const TURN_SESSION_LIMIT = 200
const LONGEST_TURN_SILENCE_MS = Math.max(...AGENT_STATES
  .filter(state => AGENT_STATE_POLICY[state].historyOutcome === 'open')
  .map(state => AGENT_STATE_POLICY[state].quiet.afterMs))

export type TurnSession = Pick<AgentStatusEvent, 'adapterId' | 'source' | 'sessionId'>

export interface TurnEnd {
  reason: 'completed' | 'interrupted'
  endedAt: number
}

/** 先結束、再開始；兩個欄位都沒有代表只延續進行中的回合。 */
interface TurnRule {
  readonly close?: PluginTurnOutcome
  /** 沒有進行中的回合也記一列。 */
  readonly closeUnseen?: true
  /** 沒有進行中的回合也重新起算 GRACE。 */
  readonly restartGrace?: true
  readonly open?: 'always' | 'after-grace'
}

const RULE_BY_OUTCOME = {
  open: { open: 'after-grace' },
  success: { close: 'success', closeUnseen: true },
  error: { close: 'error', closeUnseen: true },
  cancelled: { close: 'interrupted', restartGrace: true },
  // OpenCode 正常結束只送 idle。
  keep: { close: 'success' },
} as const satisfies Record<(typeof AGENT_STATE_POLICY)[AgentState]['historyOutcome'], TurnRule>

const RULE_BY_STATE: ReadonlyMap<AgentState, TurnRule> = new Map<AgentState, TurnRule>([
  ...AGENT_STATES.map(state => [state, RULE_BY_OUTCOME[AGENT_STATE_POLICY[state].historyOutcome]] as const),
  ['waiting-input', {}],
])

const NEW_PROMPT: TurnRule = { close: 'interrupted', open: 'always' }
// 執行中補送的提示併入同一回合。
const JOINED_PROMPT: TurnRule = {}
// 自動壓縮會在回合中觸發 SessionStart；閒置時也可能壓縮。兩者都不開始也不結束回合。
const RULE_BY_EVENT: ReadonlyMap<string, TurnRule> = new Map<string, TurnRule>([
  ['UserPromptSubmit/thinking', NEW_PROMPT],
  // OpenCode：排進同一回合的提示不會送出這個事件。
  ['chat.message/thinking', NEW_PROMPT],
  ['SessionStart/idle', {}],
  ['PreCompact/thinking', {}],
  ['PostCompact/thinking', {}],
  ['PostCompact/idle', {}],
  ['session.aborted/idle', RULE_BY_OUTCOME.cancelled],
  // 監看器已經用 end() 結算；這個補送的事件可能排在新提示之後。
  [`${TURN_END_EVENT}/idle`, {}],
])
// 子代理做事不是使用者的回合，只代表進行中的回合還在動。
const SUBAGENT_RULE: TurnRule = {}

interface SessionTurns {
  agent: PluginTurn['agent']
  /** 進行中的回合；startSeen 為 false 時 openedAt 只是第一次看到它的時間。 */
  turn: { openedAt: number, startSeen: boolean, workedAt: number, id: string | undefined } | null
  /** 看得到這個 session 的提示：一個提示一回合，其他事件都不能多開或多記一列。 */
  prompted: boolean
  lastAt: number
  graceFrom: number
  /** 確知它目前沒在跑，所以下一個進行中事件就是開始。 */
  atRest: boolean
}

export interface TurnLedger {
  record(event: AgentStatusEvent): void
  end(session: TurnSession, end: TurnEnd): void
  list(cursor?: unknown): PluginTurnResult | { ok: false, error: 'invalid_request' }
}

export interface TurnLedgerDeps {
  now(): number
  onChanged?(): void
}

/** 等人輸入或恢復 session 都不算在工作。 */
const isWorking = (state: AgentState): boolean => state !== 'waiting-input' && AGENT_STATE_POLICY[state].historyOutcome === 'open'

const keyOf = (session: TurnSession): string => `${session.adapterId ?? ''}:${agentSessionKey(session)}`

export function createTurnLedger({ now, onChanged }: TurnLedgerDeps): TurnLedger {
  const epoch = randomUUID()
  const sessions = new Map<string, SessionTurns>()
  const rows: PluginTurn[] = []
  let latestSeq = 0
  let listeningSince = now()

  function sessionFor(event: AgentStatusEvent): SessionTurns {
    const key = keyOf(event)
    const session = sessions.get(key) ?? {
      agent: event.adapterId === 'generic-http' ? 'other' : familyOfSource(event.source) ?? 'other',
      turn: null,
      prompted: false,
      lastAt: event.timestamp,
      graceFrom: Number.NEGATIVE_INFINITY,
      // 靜默超過任何狀態的期限，等於沒有回合在跑。
      atRest: event.timestamp - listeningSince > LONGEST_TURN_SILENCE_MS,
    }
    sessions.delete(key)
    sessions.set(key, session)
    return session
  }

  function evict(): void {
    if (sessions.size <= TURN_SESSION_LIMIT) return
    const [key, oldest] = sessions.entries().next().value!
    sessions.delete(key)
    // 丟掉的回合可能還在跑，它的下一個事件不能被當成新的開始。
    if (oldest.turn) listeningSince = now()
  }

  function addRow(session: SessionTurns, outcome: PluginTurnOutcome, endedAt: number): void {
    latestSeq += 1
    const startedAt = session.turn?.startSeen ? session.turn.openedAt : null
    rows.push(Object.freeze({ seq: latestSeq, agent: session.agent, outcome, startedAt, endedAt }))
    if (rows.length > PLUGIN_TURN_LIMIT) rows.shift()
  }

  function finish(session: SessionTurns, outcome: PluginTurnOutcome, endedAt: number): void {
    addRow(session, outcome, endedAt)
    session.turn = null
    session.atRest = true
  }

  function apply(session: SessionTurns, rule: TurnRule, at: number, receivedAt: number, turnId: string | undefined): void {
    // 取絕對值：時鐘被往回調時，GRACE 不會跟著變長。
    const inGrace = Math.abs(receivedAt - session.graceFrom) <= TURN_GRACE_MS
    if (rule.close) {
      const counted = session.turn !== null || (rule.closeUnseen && !session.prompted && !inGrace)
      // 新提示代表上一回合早就停了，只知道最後一次看到它工作是什麼時候。
      if (counted) finish(session, rule.close, rule.open ? session.turn?.workedAt ?? at : at)
      if (counted || rule.restartGrace) session.graceFrom = receivedAt
      session.atRest = true
    }
    if (!rule.open) return
    if (rule.open === 'always') session.prompted = true
    if (session.turn) return
    if (rule.open === 'always') session.turn = { openedAt: at, startSeen: true, workedAt: at, id: turnId }
    else if (!inGrace && !session.prompted) session.turn = { openedAt: at, startSeen: session.atRest, workedAt: at, id: turnId }
    session.atRest = false
  }

  function notifyIfAdded(previousSeq: number): void {
    if (latestSeq !== previousSeq) onChanged?.()
  }

  return {
    record(event) {
      if (isIntegrationTestEvent(event) || event.sessionId === 'unknown') return
      const known = event.subagent ? SUBAGENT_RULE : RULE_BY_EVENT.get(`${event.originalEvent}/${event.state}`) ?? RULE_BY_STATE.get(event.state)
      if (!known) return
      const previousSeq = latestSeq
      const session = sessionFor(event)
      const joinsTurn = event.turnId !== undefined && session.turn?.id === event.turnId
      const rule = known === NEW_PROMPT && joinsTurn ? JOINED_PROMPT : known
      // 時鐘往回調時不倒退，同一個 session 的回合才不會重疊。
      const at = Math.max(session.lastAt, event.timestamp)
      apply(session, rule, at, event.timestamp, event.turnId)
      session.lastAt = at
      if (session.turn && isWorking(event.state)) session.turn.workedAt = at
      evict()
      notifyIfAdded(previousSeq)
    },
    end(target, { reason, endedAt }) {
      const session = sessions.get(keyOf(target))
      if (!session?.turn) return
      const receivedAt = now()
      const previousSeq = latestSeq
      const at = Math.max(session.turn.openedAt, Math.min(endedAt, receivedAt))
      finish(session, reason === 'completed' ? 'success' : 'interrupted', at)
      session.graceFrom = receivedAt
      session.lastAt = Math.max(session.lastAt, at)
      notifyIfAdded(previousSeq)
    },
    list(cursor) {
      const oldestSeq = latestSeq - rows.length + 1
      let after = 0
      if (cursor !== undefined) {
        if (!isRecord(cursor) || typeof cursor.epoch !== 'string'
          || typeof cursor.after !== 'number' || !Number.isSafeInteger(cursor.after) || cursor.after < 0) {
          return { ok: false, error: 'invalid_request' }
        }
        if (cursor.epoch === epoch) {
          // 這個 epoch 沒發過的游標：回空的會讓插件一直等到追上為止，中間全漏而不自知。
          if (cursor.after > latestSeq) return { ok: false, error: 'invalid_request' }
          after = cursor.after
        }
      }
      return { epoch, oldestSeq, latestSeq, rows: rows.slice(Math.max(0, after - oldestSeq + 1)) }
    },
  }
}
