import type { AgentSession, AgentSource, AgentState, AgentStatusEvent } from '#shared/types/agent.ts'
import { AGENT_STATE_POLICY, isAgentState, isIntegrationTestEvent, isQuotaCapableSource } from '#shared/types/agent.ts'
import { isHostAppId, type AgentHost } from '#shared/types/host-app.ts'
import type { PermissionRequestView } from '#shared/types/permission.ts'
import type { SessionJumpAction, SessionJumpResult } from '#shared/types/session-jump.ts'
import { backend } from '#src/backend.ts'
import { evictionCandidate } from '#src/utils/session-eviction.ts'
import { AGENT_STATE_PRESENTATION } from '#src/utils/agent-state-presentation.ts'
import { agentSessionKey } from '#shared/utils/session-key.ts'
import { SESSION_REMOVE_MS, sessionLifecycleAction } from '#shared/utils/session-lifecycle.ts'
import { shouldPlaySuccessSound } from '#src/utils/sound-policy.ts'
import type { usePetMood } from '#src/stores/agent/mood.ts'
import { isUrgentForPresentation } from '#src/stores/agent/presentation.ts'
import type { useSoundCues } from '#src/stores/agent/sound-cues.ts'
import type { useToastQueue } from '#src/stores/agent/toast.ts'
import type { useUnreadAlerts } from '#src/stores/agent/unread-alerts.ts'
import type { ViewSession } from '#src/stores/agent/session-views.ts'

const MAX_SESSION_COUNT = 200

function sanitizeHost(value: unknown): AgentHost | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (!isHostAppId(raw.app)) return undefined
  if (raw.kind !== 'terminal' && raw.kind !== 'ide' && raw.kind !== 'desktop' && raw.kind !== 'unknown') return undefined
  return { kind: raw.kind, app: raw.app, switchable: raw.switchable === true }
}

type PendingPermission = Pick<PermissionRequestView, 'agentId' | 'sessionId' | 'receivedAt'>

// broker 的 agentId 就是 AgentSource 字串，請求與它卡住的 session 用同一個 key。
const permissionSessionKey = ({ agentId, sessionId }: Pick<PendingPermission, 'agentId' | 'sessionId'>): string => agentSessionKey({ source: agentId, sessionId })

export interface SessionsDeps {
  sessionsByKey: Map<string, ViewSession>
  petMood: ReturnType<typeof usePetMood>
  showToast: ReturnType<typeof useToastQueue>['showToast']
  unreadAlerts: Pick<ReturnType<typeof useUnreadAlerts>, 'noteUnreadResult' | 'scheduleWaitingInputReminder' | 'cancelWaitingInputReminder'>
  clearPresentation: () => void
  emitCue: ReturnType<typeof useSoundCues>['emitCue']
  markQuotaStale: () => void
  /** 權限模組在 session 之後才建立，所以用函式延後解析。 */
  pendingPermissions: () => readonly PendingPermission[]
}

export function useSessions(deps: SessionsDeps) {
  const { sessionsByKey, petMood, showToast, unreadAlerts } = deps
  // 沒有真實事件、只由這裡降到閒置的 session，原本是什麼狀態。
  const quietSettledFrom = new Map<string, AgentState>()

  // 忘掉一個 session 只有這一條路；session 物件上的欄位跟著物件消失。
  function forgetSession(key: string): void {
    sessionsByKey.delete(key)
    petMood.forgetTask(key)
    quietSettledFrom.delete(key)
    unreadAlerts.cancelWaitingInputReminder(key)
  }

  function addSession(session: ViewSession): void {
    if (sessionsByKey.size >= MAX_SESSION_COUNT) {
      const victim = evictionCandidate(sessionsByKey.values())
      if (victim) forgetSession(victim.key)
    }
    sessionsByKey.set(session.key, session)
  }

  function handleEvent(event: AgentStatusEvent): void {
    const key = agentSessionKey(event)
    const existing = sessionsByKey.get(key)
    const prevState = existing?.state
    const host = sanitizeHost(event.host)

    if (isIntegrationTestEvent(event) && event.state === 'offline') {
      forgetSession(key)
      return
    }

    if (existing) {
      if (event.state !== prevState) {
        existing.stateChangedAt = event.timestamp
        delete existing.noticeDismissed
      }
      existing.state = event.state
      existing.lastSeenAt = event.timestamp
      existing.project = event.project
      existing.projectId = event.projectId
      existing.routedPetId = event.routedPetId
      existing.toolName = event.toolName
      existing.permissionNotice = event.permissionNotice
      if (host) existing.host = host
    } else {
      addSession({
        key,
        source: event.source,
        sessionId: event.sessionId,
        project: event.project,
        projectId: event.projectId,
        routedPetId: event.routedPetId,
        state: event.state,
        lastSeenAt: event.timestamp,
        firstSeenAt: event.timestamp,
        stateChangedAt: event.timestamp,
        toolName: event.toolName,
        permissionNotice: event.permissionNotice,
        ...(host ? { host } : {}),
      })
    }

    if (isUrgentForPresentation(event.state)) deps.clearPresentation()

    // Read before awardTaskProgress clears it on a terminal state.
    const taskStartedAt = petMood.taskStartedAt(key)
    const taskElapsedMs = taskStartedAt === undefined ? undefined : Date.now() - taskStartedAt

    // 清理降到閒置後才來的事件代表工作沒停：用降級前的狀態算進度，工作計時才不會重來。
    petMood.awardTaskProgress(event, key, quietSettledFrom.get(key) ?? prevState)
    quietSettledFrom.delete(key)

    if (event.state === 'waiting-input') {
      if (prevState !== 'waiting-input') unreadAlerts.scheduleWaitingInputReminder(key)
    } else {
      unreadAlerts.cancelWaitingInputReminder(key)
    }

    if ((event.state === 'success' || event.state === 'error') && prevState !== event.state) {
      if (isQuotaCapableSource(event.source)) deps.markQuotaStale()
      showToast(
        event.source,
        event.project,
        event.state,
        taskElapsedMs,
      )
      unreadAlerts.noteUnreadResult(event.state)
      petMood.rewardOutcome(event.state)
      if (event.state !== 'success' || shouldPlaySuccessSound(taskElapsedMs)) deps.emitCue(AGENT_STATE_PRESENTATION[event.state].cue)
      return
    }

    if (event.state === 'waiting-permission' && prevState !== 'waiting-permission') {
      deps.emitCue(AGENT_STATE_PRESENTATION['waiting-permission'].cue)
    }
  }

  // 只改顯示：不發通知、不播音效、不動 lastSeenAt，下一個真實事件會直接蓋過。
  function sweepQuietSessions() {
    const now = Date.now()
    const pending = new Set(deps.pendingPermissions().map(permissionSessionKey))
    for (const session of [...sessionsByKey.values()]) {
      const next = sessionLifecycleAction(session, now, { hasPendingPermission: pending.has(session.key) })
      if (next === null) continue
      if (next === 'remove') {
        forgetSession(session.key)
        continue
      }
      unreadAlerts.cancelWaitingInputReminder(session.key)
      if (!quietSettledFrom.has(session.key)) quietSettledFrom.set(session.key, session.state)
      session.state = next
      session.permissionNotice = undefined
      // 降到閒置時工作可能還在跑，保留計時；判定程序不在了才放掉。
      if (AGENT_STATE_POLICY[next].historyOutcome === 'cancelled') petMood.forgetTask(session.key)
    }
  }

  // Merge main's mirror without replaying events (no toasts, mood or sound) and never over live data.
  function restoreSessionSnapshot(entries: unknown): number {
    if (!Array.isArray(entries)) return 0
    const now = Date.now()
    let restored = 0
    for (const raw of entries.slice(0, MAX_SESSION_COUNT)) {
      if (!raw || typeof raw !== 'object') continue
      const entry = raw as Partial<AgentSession>
      if (typeof entry.source !== 'string' || typeof entry.sessionId !== 'string') continue
      if (!isAgentState(entry.state)) continue
      if (typeof entry.lastSeenAt !== 'number' || !Number.isFinite(entry.lastSeenAt)) continue
      if (now - entry.lastSeenAt > SESSION_REMOVE_MS) continue
      const key = agentSessionKey({ source: entry.source, sessionId: entry.sessionId })
      if (sessionsByKey.has(key)) continue
      const restoredHost = sanitizeHost(entry.host)
      addSession({
        key,
        source: entry.source as AgentSource,
        sessionId: entry.sessionId,
        project: typeof entry.project === 'string' ? entry.project : undefined,
        projectId: typeof entry.projectId === 'string' ? entry.projectId : undefined,
        routedPetId: typeof entry.routedPetId === 'string' ? entry.routedPetId : undefined,
        state: entry.state,
        lastSeenAt: entry.lastSeenAt,
        firstSeenAt: typeof entry.firstSeenAt === 'number' && Number.isFinite(entry.firstSeenAt) ? entry.firstSeenAt : entry.lastSeenAt,
        stateChangedAt: typeof entry.stateChangedAt === 'number' && Number.isFinite(entry.stateChangedAt) ? entry.stateChangedAt : entry.lastSeenAt,
        toolName: typeof entry.toolName === 'string' ? entry.toolName : undefined,
        ...(restoredHost ? { host: restoredHost } : {}),
      })
      restored += 1
    }
    // 主程序存的是最後一個事件；現在該顯示什麼要重新算，不等下一次定時清掃。
    if (restored > 0) {
      showPendingPermissions(deps.pendingPermissions())
      sweepQuietSessions()
    }
    return restored
  }

  function clearOfflineSessions() {
    for (const session of [...sessionsByKey.values()]) {
      if (session.state === 'offline') forgetSession(session.key)
    }
  }

  // 請求本身就是 session 在那一刻等著回答的證據；agent 不一定另外送事件，視窗重載時兩者先後也不一定。
  function showPendingPermissions(requests: readonly PendingPermission[]): void {
    for (const request of requests) {
      const session = sessionsByKey.get(permissionSessionKey(request))
      if (!session || request.receivedAt <= session.lastSeenAt) continue
      if (session.state !== 'waiting-permission') session.stateChangedAt = request.receivedAt
      session.state = 'waiting-permission'
      session.lastSeenAt = request.receivedAt
      unreadAlerts.cancelWaitingInputReminder(session.key)
    }
  }

  /** `remaining` 是還沒回答的請求：同一個 session 還有別的，就仍在等待。 */
  function settleWaitingPermission(settled: PendingPermission, remaining: readonly PendingPermission[]): void {
    const key = permissionSessionKey(settled)
    const session = sessionsByKey.get(key)
    if (!session || session.state !== 'waiting-permission') return
    if (remaining.some(request => permissionSessionKey(request) === key)) return
    // Codex/Claude may never send a follow-up hook event after the request resolves; without this
    // the pet stays on "Waiting Permission". Visual-only fallback: any real event overwrites it.
    if (!quietSettledFrom.has(key)) quietSettledFrom.set(key, session.state)
    session.state = 'idle'
    session.permissionNotice = undefined
  }

  function sessionByKey(key: string): AgentSession | undefined {
    return sessionsByKey.get(key)
  }

  /** The main process holds the path and app id. */
  async function runSessionJump(key: string, action: SessionJumpAction): Promise<SessionJumpResult> {
    const session = sessionsByKey.get(key)
    const api = backend()
    if (!session || !api) return { ok: false, error: 'unknown_session' }
    try {
      return await api.runSessionJump({ action, source: session.source, sessionId: session.sessionId })
    } catch {
      return { ok: false, error: 'failed' }
    }
  }

  return {
    handleEvent,
    cleanupStale: sweepQuietSessions,
    restoreSessionSnapshot,
    removeSession: forgetSession,
    clearOfflineSessions,
    settleWaitingPermission,
    showPendingPermissions,
    sessionByKey,
    runSessionJump,
  }
}
