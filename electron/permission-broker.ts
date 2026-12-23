import { readClock } from './read-clock.ts'
import { randomUUID } from 'node:crypto'
import type { AgentCapabilities } from '#shared/types/capabilities.ts'
import type {
  PermissionDecisionSource,
  PermissionDecisionValue,
  PermissionRequestStatus,
  PermissionRequestView,
} from '#shared/types/permission.ts'
import { isOpaqueId128 as isIdentifier } from '#shared/types/id-patterns.ts'
import type { PermissionAuditRecord } from './permission-audit.ts'
import { isDecision, isHotkeyRisk, readRequestContent, readRequestIdentity, type PermissionRequestContent, type PermissionRequestIdentity } from './permission/request-content.ts'

// Finished requests are kept only briefly (replay protection + late polls).
const DEFAULT_MAX_REQUEST_RECORDS = 5_000
const TERMINAL_RETENTION_MS = 10 * 60_000
const MAX_TERMINAL_RECORDS = 200
const MAX_ACTIVE_PER_SESSION = 20

export type PermissionDeliveryResult = 'delivered' | 'already_resolved' | 'rejected'

export interface AdapterPermissionDecision {
  decisionId: string
  requestId: string
  generation: number
  decision: PermissionDecisionValue
  decidedAt: number
  decidedBy: PermissionDecisionSource
}

export interface PermissionAdapterPort {
  readonly id: string
  readonly capabilities: Pick<AgentCapabilities, 'permissions' | 'permissionModes'>
  respond(
    responseHandle: unknown,
    decision: Readonly<AdapterPermissionDecision>,
    signal: AbortSignal,
  ): Promise<PermissionDeliveryResult>
}

export type CreatePermissionResult =
  | { ok: true; request: PermissionRequestView }
  | {
    ok: false
    error:
      | 'adapter_unavailable'
      | 'capability_denied'
      | 'invalid_request'
      | 'duplicate_request'
      | 'capacity_exceeded'
  }

export type DecidePermissionResult =
  | { ok: true; status: PermissionRequestStatus }
  | { ok: false; error: 'not_found' | 'invalid_decision' | 'conflict'; status?: PermissionRequestStatus }

export type ExternalResolutionReason =
  | 'agent_resolved'
  | 'adapter_disconnected'
  | 'session_ended'
  | 'system_lock'
  | 'system_suspend'
  | 'broker_shutdown'

interface RegisteredAdapter {
  id: string
  permissions: AgentCapabilities['permissions']
  permissionModes: ReadonlySet<PermissionDecisionValue>
  respond: PermissionAdapterPort['respond']
}

interface InternalPermissionRequest extends PermissionRequestIdentity, Omit<PermissionRequestContent, 'ttlMs'> {
  adapterId: string
  receivedAt: number
  expiresAt: number
  status: PermissionRequestStatus
  adapter: RegisteredAdapter
  finishedAt?: number
  deliveryAbort?: AbortController
}

export interface PermissionBrokerOptions {
  now?: () => number
  randomId?: () => string
  onChanged?: () => void
  onAudit?: (record: Readonly<PermissionAuditRecord>) => void
  maxRequestRecords?: number
}

function isDecisionSource(value: unknown): value is PermissionDecisionSource {
  return value === 'bubble' || value === 'hotkey' || value === 'panel'
}

function isTerminal(status: PermissionRequestStatus): boolean {
  return status !== 'pending' && status !== 'deciding'
}

export class PermissionBroker {
  private readonly adapters = new Map<string, RegisteredAdapter>()
  private readonly requests = new Map<string, InternalPermissionRequest>()
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly now: () => number
  private readonly randomId: () => string
  private readonly onChanged?: () => void
  private readonly onAudit?: (record: Readonly<PermissionAuditRecord>) => void
  private readonly maxRequestRecords: number

  constructor(options: PermissionBrokerOptions = {}) {
    this.now = options.now ?? Date.now
    this.randomId = options.randomId ?? randomUUID
    this.onChanged = options.onChanged
    this.onAudit = options.onAudit
    this.maxRequestRecords = Number.isSafeInteger(options.maxRequestRecords)
      && (options.maxRequestRecords ?? 0) > 0
      ? options.maxRequestRecords!
      : DEFAULT_MAX_REQUEST_RECORDS
  }

  registerAdapter(port: PermissionAdapterPort): void {
    const permissions = port?.capabilities?.permissions
    const rawModes = port?.capabilities?.permissionModes
    if (
      !isIdentifier(port?.id)
      || this.adapters.has(port.id)
      || (permissions !== 'none' && permissions !== 'observe' && permissions !== 'respond')
      || !Array.isArray(rawModes)
      || typeof port?.respond !== 'function'
    ) {
      throw new Error('Invalid or duplicate permission adapter')
    }
    const validModes = rawModes.every(isDecision)
    const permissionModes = new Set(rawModes)
    const modesMatchCapability = permissions === 'respond'
      ? rawModes.length > 0
      : rawModes.length === 0
    if (!validModes || permissionModes.size !== rawModes.length || !modesMatchCapability) {
      throw new Error('Invalid permission adapter capability modes')
    }
    this.adapters.set(port.id, {
      id: port.id,
      permissions,
      permissionModes,
      respond: port.respond.bind(port),
    })
  }

  createRequest(adapterId: string, input: unknown): CreatePermissionResult {
    const adapter = this.adapters.get(adapterId)
    if (!adapter) return { ok: false, error: 'adapter_unavailable' }
    if (adapter.permissions !== 'respond') return { ok: false, error: 'capability_denied' }
    const identity = readRequestIdentity(input)
    if (!identity) return { ok: false, error: 'invalid_request' }
    if (this.requests.has(identity.requestId)) return { ok: false, error: 'duplicate_request' }
    if (this.countActiveForSession(adapterId, identity.sessionId) >= MAX_ACTIVE_PER_SESSION) {
      return { ok: false, error: 'capacity_exceeded' }
    }
    this.pruneTerminal()
    if (this.activeRequests().length >= this.maxRequestRecords) {
      return { ok: false, error: 'capacity_exceeded' }
    }
    const content = readRequestContent(input, adapter.permissionModes)
    if (!content.ok) return content

    const receivedAt = readClock(this.now)
    if (receivedAt === null) return { ok: false, error: 'invalid_request' }
    const { ttlMs, ...shown } = content.value
    const request: InternalPermissionRequest = {
      ...identity,
      ...shown,
      adapterId,
      receivedAt,
      expiresAt: receivedAt + ttlMs,
      status: 'pending',
      adapter,
    }
    this.requests.set(request.requestId, request)
    this.scheduleExpiry(request)
    this.emitChanged()
    const queueSize = this.activeRequests().length
    return { ok: true, request: this.toView(request, queueSize, queueSize) }
  }

  listRequests(): PermissionRequestView[] {
    this.expireDue()
    const active = this.activeRequests()
    return active.map((request, index) => this.toView(request, index + 1, active.length))
  }

  hasActiveRequests(): boolean {
    this.expireDue()
    for (const request of this.requests.values()) {
      if (!isTerminal(request.status)) return true
    }
    return false
  }

  isRequestActive(requestId: string): boolean {
    this.expireDue()
    const request = this.requests.get(requestId)
    return Boolean(request && !isTerminal(request.status))
  }

  async decide(
    requestId: string,
    decision: unknown,
    decidedBy: unknown,
  ): Promise<DecidePermissionResult> {
    if (!isDecision(decision) || !isDecisionSource(decidedBy)) {
      return { ok: false, error: 'invalid_decision' }
    }
    const request = this.requests.get(requestId)
    if (!request) return { ok: false, error: 'not_found' }

    if (request.status !== 'pending') {
      return { ok: false, error: 'conflict', status: request.status }
    }
    const startedAt = readClock(this.now)
    if (startedAt === null || startedAt >= request.expiresAt) {
      this.finish(request, 'expired', 'ttl')
      this.emitChanged()
      return { ok: false, error: 'conflict', status: 'expired' }
    }
    if (!request.allowedDecisions.includes(decision)) {
      return { ok: false, error: 'invalid_decision', status: request.status }
    }

    request.status = 'deciding'
    request.deliveryAbort = new AbortController()
    this.emitChanged()
    const adapterDecision: Readonly<AdapterPermissionDecision> = Object.freeze({
      decisionId: this.randomId(),
      requestId: request.requestId,
      generation: request.generation,
      decision,
      decidedAt: startedAt,
      decidedBy,
    })

    let delivery: PermissionDeliveryResult
    try {
      delivery = await request.adapter.respond(
        request.responseHandle,
        adapterDecision,
        request.deliveryAbort.signal,
      )
    } catch {
      if (request.status !== 'deciding') {
        return { ok: false, error: 'conflict', status: request.status }
      }
      this.finish(request, 'delivery_failed', 'adapter_error', decision, decidedBy)
      this.emitChanged()
      return { ok: true, status: 'delivery_failed' }
    }

    if (request.status !== 'deciding') {
      return { ok: false, error: 'conflict', status: request.status }
    }

    if (delivery === 'delivered') {
      const status = decision === 'allow_once' ? 'allowed' : 'denied'
      this.finish(request, status, 'delivered', decision, decidedBy)
      this.emitChanged()
      return { ok: true, status }
    }
    if (delivery === 'already_resolved') {
      this.finish(request, 'cancelled', 'already_resolved', decision, decidedBy)
      this.emitChanged()
      return { ok: true, status: 'cancelled' }
    }
    this.finish(request, 'delivery_failed', 'adapter_rejected', decision, decidedBy)
    this.emitChanged()
    return { ok: true, status: 'delivery_failed' }
  }

  resolveExternally(requestId: string, reason: ExternalResolutionReason): boolean {
    const request = this.requests.get(requestId)
    if (!request || isTerminal(request.status)) return false
    this.finish(request, 'cancelled', reason)
    this.emitChanged()
    return true
  }

  expireDue(now = readClock(this.now) ?? Number.POSITIVE_INFINITY): number {
    let expired = 0
    for (const request of this.requests.values()) {
      if (isTerminal(request.status) || now < request.expiresAt) continue
      this.finish(request, 'expired', 'ttl')
      expired += 1
    }
    if (expired > 0) this.emitChanged()
    return expired
  }

  shutdown(): void {
    let changed = false
    for (const request of this.requests.values()) {
      if (isTerminal(request.status)) continue
      this.finish(request, 'cancelled', 'broker_shutdown')
      changed = true
    }
    this.adapters.clear()
    for (const timer of this.expiryTimers.values()) clearTimeout(timer)
    this.expiryTimers.clear()
    if (changed) this.emitChanged()
  }

  private toView(
    request: InternalPermissionRequest,
    queuePosition: number,
    queueSize: number,
  ): PermissionRequestView {
    return {
      requestId: request.requestId,
      adapterId: request.adapterId,
      agentId: request.agentId,
      sessionId: request.sessionId,
      ...(request.projectId ? { projectId: request.projectId } : {}),
      generation: request.generation,
      action: request.action,
      description: request.description,
      details: [...request.details],
      truncatedChars: request.truncatedChars,
      risk: request.risk,
      network: request.network,
      receivedAt: request.receivedAt,
      expiresAt: request.expiresAt,
      status: request.status,
      allowedDecisions: [...request.allowedDecisions],
      queuePosition,
      queueSize,
      hotkeyEligible: request.status === 'pending'
        && isHotkeyRisk(request.risk)
        && !request.truncated,
      truncated: request.truncated,
    }
  }

  private finish(
    request: InternalPermissionRequest,
    status: PermissionRequestStatus,
    terminalReason: string,
    decision?: PermissionDecisionValue,
    decidedBy?: PermissionDecisionSource,
  ): void {
    const expiryTimer = this.expiryTimers.get(request.requestId)
    if (expiryTimer) {
      clearTimeout(expiryTimer)
      this.expiryTimers.delete(request.requestId)
    }
    request.deliveryAbort?.abort()
    request.deliveryAbort = undefined
    request.status = status
    request.finishedAt = readClock(this.now) ?? request.expiresAt
    const auditRecord: PermissionAuditRecord = {
      requestId: request.requestId,
      adapterId: request.adapterId,
      agentId: request.agentId,
      sessionId: request.sessionId,
      generation: request.generation,
      receivedAt: request.receivedAt,
      resolvedAt: readClock(this.now) ?? request.expiresAt,
      status,
      ...(decision ? { decision } : {}),
      ...(decidedBy ? { decidedBy } : {}),
      terminalReason,
      action: request.action,
      risk: request.risk,
    }
    try {
      this.onAudit?.(Object.freeze(auditRecord))
    } catch {
      // Must not alter an already-terminal decision.
    }
  }

  private emitChanged(): void {
    try {
      this.onChanged?.()
    } catch {
      // Observers must not interrupt the state transition.
    }
  }

  hasRecentRequestForSession(adapterId: string, sessionId: string, withinMs: number): boolean {
    const now = readClock(this.now) ?? 0
    for (const request of this.requests.values()) {
      if (request.adapterId !== adapterId || request.sessionId !== sessionId) continue
      if (!isTerminal(request.status)) return true
      if (now - (request.finishedAt ?? 0) <= withinMs) return true
    }
    return false
  }

  hasRecord(requestId: string): boolean {
    return this.requests.has(requestId)
  }

  private pruneTerminal(): void {
    const now = readClock(this.now) ?? 0
    const finished: InternalPermissionRequest[] = []
    for (const request of this.requests.values()) {
      if (isTerminal(request.status)) finished.push(request)
    }
    if (finished.length === 0) return
    const excess = Math.max(0, finished.length - MAX_TERMINAL_RECORDS)
    finished.forEach((request, index) => {
      const expired = now - (request.finishedAt ?? now) >= TERMINAL_RETENTION_MS
      if (index < excess || expired) this.requests.delete(request.requestId)
    })
  }

  private countActiveForSession(adapterId: string, sessionId: string): number {
    let count = 0
    for (const request of this.requests.values()) {
      if (!isTerminal(request.status) && request.adapterId === adapterId && request.sessionId === sessionId) count += 1
    }
    return count
  }

  // 迭代順序即佇列順序：紀錄不會重新插入，所以不必排序。
  private activeRequests(): InternalPermissionRequest[] {
    const active: InternalPermissionRequest[] = []
    for (const request of this.requests.values()) {
      if (!isTerminal(request.status)) active.push(request)
    }
    return active
  }

  private scheduleExpiry(request: InternalPermissionRequest): void {
    const now = readClock(this.now) ?? request.receivedAt
    const delay = Math.max(0, request.expiresAt - now)
    const timer = setTimeout(() => {
      this.expiryTimers.delete(request.requestId)
      const current = readClock(this.now) ?? Number.POSITIVE_INFINITY
      if (current < request.expiresAt && !isTerminal(request.status)) {
        this.scheduleExpiry(request)
        return
      }
      if (isTerminal(request.status)) return
      this.finish(request, 'expired', 'ttl')
      this.emitChanged()
    }, Math.min(delay, 2_147_483_647))
    timer.unref?.()
    this.expiryTimers.set(request.requestId, timer)
  }
}
