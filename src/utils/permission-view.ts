import type {
  PermissionDecideResult,
  PermissionOutcomeKind,
  PermissionRequestStatus,
  PermissionRequestView,
  PermissionRisk,
} from '#shared/types/permission.ts'
import type { TranslationKey } from '#shared/i18n.ts'

export const PERMISSION_OUTCOME_LABEL_KEYS = {
  expired: 'permission.outcomeExpired',
  cancelled: 'permission.outcomeCancelled',
  delivery_failed: 'permission.outcomeDeliveryFailed',
  conflict: 'permission.outcomeConflict',
  error: 'permission.outcomeError',
} as const satisfies Record<PermissionOutcomeKind, TranslationKey>

export const PERMISSION_RISK_LABEL_KEYS = {
  high: 'permissionRiskHigh',
  medium: 'permissionRiskMedium',
  low: 'permissionRiskLow',
  unknown: 'permissionRiskUnknown',
} as const satisfies Record<PermissionRisk, TranslationKey>

export const PERMISSION_URGENT_MS = 15_000

const EXPIRY_SLACK_MS = 2_000

export const PERMISSION_OUTCOME_VISIBLE_MS = 5_000
export const PERMISSION_FAILURE_VISIBLE_MS = 8_000

export function permissionRemainingMs(
  request: Pick<PermissionRequestView, 'expiresAt'>,
  now: number,
): number {
  return Math.max(0, request.expiresAt - now)
}

export function permissionRemainingFraction(
  request: Pick<PermissionRequestView, 'expiresAt' | 'receivedAt'>,
  now: number,
): number {
  const total = request.expiresAt - request.receivedAt
  if (!(total > 0)) return 0
  return Math.min(1, Math.max(0, (request.expiresAt - now) / total))
}

export function permissionIsUrgent(
  request: Pick<PermissionRequestView, 'expiresAt'>,
  now: number,
): boolean {
  return permissionRemainingMs(request, now) < PERMISSION_URGENT_MS
}

export function inferVanishedOutcome(
  request: Pick<PermissionRequestView, 'expiresAt'>,
  now: number,
): PermissionOutcomeKind {
  // The broker's broadcast lands a moment after its expiry timer fires, so allow slack for IPC latency.
  return now >= request.expiresAt - EXPIRY_SLACK_MS ? 'expired' : 'cancelled'
}

export function outcomeVisibleMs(kind: PermissionOutcomeKind): number {
  return kind === 'delivery_failed' || kind === 'error' ? PERMISSION_FAILURE_VISIBLE_MS : PERMISSION_OUTCOME_VISIBLE_MS
}

export function classifyDecideResponse(
  response: { ok: boolean; status?: PermissionRequestStatus; error?: string } | null | undefined,
): PermissionDecideResult {
  if (!response) return { ok: false, kind: 'error' }
  const { status } = response
  if (response.ok && (status === 'allowed' || status === 'denied')) return { ok: true, status }
  if (status === 'delivery_failed') return { ok: false, kind: 'delivery_failed' }
  if (status === 'expired') return { ok: false, kind: 'expired' }
  // The agent (or another window) already answered this request.
  if (status === 'cancelled' || status === 'allowed' || status === 'denied') return { ok: false, kind: 'cancelled' }
  return { ok: false, kind: response.error === 'conflict' ? 'conflict' : 'error' }
}

/** Buttons stay inert this long after a request appears, so a click aimed at the previous one cannot land on it. */
export const PERMISSION_CLICK_GUARD_MS = 300

export interface PermissionQueueGroup {
  first: PermissionRequestView
  requestIds: string[]
  count: number
}

/** Each request keeps its own id: folding only changes how the list is drawn, never what a decision applies to. */
export function groupPermissionRequests(requests: ReadonlyArray<PermissionRequestView>): PermissionQueueGroup[] {
  const groups: PermissionQueueGroup[] = []
  for (const request of requests) {
    const last = groups[groups.length - 1]
    if (
      last
      && last.first.agentId === request.agentId
      && last.first.sessionId === request.sessionId
      && last.first.action === request.action
      && last.first.description === request.description
      && last.first.details.join('\n') === request.details.join('\n')
    ) {
      last.requestIds.push(request.requestId)
      last.count += 1
    } else {
      groups.push({ first: request, requestIds: [request.requestId], count: 1 })
    }
  }
  return groups
}
