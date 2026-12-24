// renderer 不自己核准、拒絕或延長任何請求；決定權全在主程序的 Permission Broker。
import { computed, onScopeDispose, shallowRef } from 'vue'
import type {
  PermissionDecideResult,
  PermissionDecisionValue,
  PermissionOutcome,
  PermissionOutcomeKind,
  PermissionRequestView,
} from '#shared/types/permission.ts'
import { backend } from '#src/backend.ts'
import type { useSessions } from '#src/stores/agent/sessions.ts'
import type { useSoundCues } from '#src/stores/agent/sound-cues.ts'
import { AGENT_STATE_PRESENTATION } from '#src/utils/agent-state-presentation.ts'
import { classifyDecideResponse, inferVanishedOutcome, outcomeVisibleMs } from '#src/utils/permission-view.ts'

type OutcomeSubject = Pick<PermissionRequestView, 'requestId' | 'agentId' | 'action' | 'projectId'>

function isActiveRequestView(request: unknown, now: number): request is PermissionRequestView {
  if (!request || typeof request !== 'object') return false
  const candidate = request as Partial<PermissionRequestView>
  return typeof candidate.requestId === 'string'
    && typeof candidate.action === 'string'
    && typeof candidate.description === 'string'
    && typeof candidate.expiresAt === 'number'
    && Number.isFinite(candidate.expiresAt)
    && candidate.expiresAt > now
    && (candidate.status === 'pending' || candidate.status === 'deciding')
    && Array.isArray(candidate.allowedDecisions)
}

export function usePermissionUi(
  sessions: Pick<ReturnType<typeof useSessions>, 'settleWaitingPermission' | 'showPendingPermissions'>,
  emitCue: ReturnType<typeof useSoundCues>['emitCue'],
) {
  const permissionRequests = shallowRef<PermissionRequestView[]>([])
  const permissionRequest = computed(() => permissionRequests.value[0] ?? null)

  const permissionOutcome = shallowRef<PermissionOutcome | null>(null)
  let permissionOutcomeTimer: ReturnType<typeof setTimeout> | null = null
  // The broker's broadcast can land before the decide() IPC result, and that result decides what the UI says.
  const decidingRequestIds = new Set<string>()

  function clearOutcomeTimer() {
    if (permissionOutcomeTimer) clearTimeout(permissionOutcomeTimer)
    permissionOutcomeTimer = null
  }

  function showPermissionOutcome(request: OutcomeSubject, kind: PermissionOutcomeKind): void {
    clearOutcomeTimer()
    permissionOutcome.value = {
      kind,
      requestId: request.requestId,
      agentId: request.agentId,
      action: request.action,
      ...(request.projectId ? { projectId: request.projectId } : {}),
      at: Date.now(),
    }
    permissionOutcomeTimer = setTimeout(dismissPermissionOutcome, outcomeVisibleMs(kind))
  }

  function dismissPermissionOutcome(): void {
    clearOutcomeTimer()
    permissionOutcome.value = null
  }

  function setPermissionRequests(value: unknown): void {
    if (!Array.isArray(value)) {
      permissionRequests.value = []
      return
    }
    const now = Date.now()
    const next = value.filter((request): request is PermissionRequestView => isActiveRequestView(request, now))
    // A request that drops out of the set is done blocking its session even without an explicit outcome (TTL expiry has no decidePermission caller).
    const stillPending = new Set(next.map(request => request.requestId))
    for (const request of permissionRequests.value) {
      if (stillPending.has(request.requestId)) continue
      if (decidingRequestIds.has(request.requestId)) continue
      sessions.settleWaitingPermission(request, next)
      showPermissionOutcome(request, inferVanishedOutcome(request, now))
    }
    if (next.length > 0 && permissionOutcome.value?.kind !== 'error') dismissPermissionOutcome()
    // Broker 的請求不一定伴隨狀態事件，所以新請求自己也要出聲；重複的由播放端節流。
    const known = new Set(permissionRequests.value.map(request => request.requestId))
    permissionRequests.value = next
    sessions.showPendingPermissions(next)
    if (next.some(request => !known.has(request.requestId))) emitCue(AGENT_STATE_PRESENTATION['waiting-permission'].cue)
  }

  async function initializePermissionRequests(): Promise<void> {
    try {
      setPermissionRequests(await backend()?.initializePermissionRequests())
    } catch {
      permissionRequests.value = []
    }
  }

  function reportShownPermission(requestId: string | null): void {
    backend()?.reportShownPermission(requestId)
  }

  async function decidePermission(
    requestId: string,
    decision: PermissionDecisionValue,
  ): Promise<PermissionDecideResult> {
    const request = permissionRequests.value.find(candidate => candidate.requestId === requestId)
    if (!request) return { ok: false, kind: 'cancelled' }
    decidingRequestIds.add(requestId)
    let result: PermissionDecideResult
    try {
      result = classifyDecideResponse(await backend()?.decidePermission(requestId, decision))
    } catch (error) {
      console.warn('[permission] decision IPC failed', error instanceof Error ? error.name : 'unknown')
      result = { ok: false, kind: 'error' }
    } finally {
      decidingRequestIds.delete(requestId)
    }
    // A failed delivery or IPC error must keep the wait showing: the agent is still blocked.
    if (result.ok || result.kind === 'cancelled' || result.kind === 'expired') {
      sessions.settleWaitingPermission(request, permissionRequests.value.filter(other => other.requestId !== requestId))
    }
    if (!result.ok) showPermissionOutcome(request, result.kind)
    return result
  }

  onScopeDispose(clearOutcomeTimer)

  return {
    permissionRequests,
    permissionRequest,
    permissionOutcome,
    dismissPermissionOutcome,
    setPermissionRequests,
    initializePermissionRequests,
    decidePermission,
    reportShownPermission,
  }
}
