import { randomUUID } from 'node:crypto'
import type { PermissionBroker } from '../permission-broker.ts'
import type { PermissionAdapterRelay, RelayHandle } from './relay.ts'
import { describeRequest } from './request-policy.ts'
import { CLAUDE_SOURCES, type CreatePayload, type RequestLookup, type ResultPayload, type SessionLookup } from './wire.ts'

const MAX_EXTERNAL_RECORDS = 400

interface ExternalRequestRecord {
  source: string
  instanceId: string
  brokerRequestId: string
  relayKey: string
  nonce?: string
  /** Main agent (`main`) or subagent id, for superseding older requests. */
  scope?: string
}

/** HTTP 狀態碼與內容；沒有 body 的就是 204。 */
export interface PermissionReply { status: number; body?: object }

const NO_CONTENT: PermissionReply = { status: 204 }
const CONFLICT: PermissionReply = { status: 409, body: { error: 'conflict' } }

export interface ExternalPermissionRequests {
  create(payload: CreatePayload): PermissionReply
  decision(lookup: RequestLookup): PermissionReply
  result(payload: ResultPayload): PermissionReply
  resolved(lookup: RequestLookup): PermissionReply
  /** Claude 沒有「已在終端機回答」的事件，所以一輪或 session 結束時把等待中的全部收掉。 */
  resolvedSession(lookup: SessionLookup): PermissionReply
}

function externalKey({ source, instanceId, permissionId }: Pick<CreatePayload, 'source' | 'instanceId' | 'permissionId'>): string {
  // 識別碼可以含冒號，所以不能用分隔字元串接。
  return JSON.stringify([source, instanceId, permissionId])
}

/** agent 自己的權限識別碼 ↔ broker 的請求；同一個外部請求重送時，不會變成兩個泡泡。 */
export function createExternalPermissionRequests(deps: {
  broker: PermissionBroker
  relay: PermissionAdapterRelay
  randomId?: () => string
}): ExternalPermissionRequests {
  const { broker, relay } = deps
  const randomId = deps.randomId ?? randomUUID
  const records = new Map<string, ExternalRequestRecord>()

  function resolveScope({ source, instanceId, scope }: SessionLookup): void {
    for (const record of records.values()) {
      if (record.source !== source || record.instanceId !== instanceId || (scope !== undefined && record.scope !== scope)) continue
      broker.resolveExternally(record.brokerRequestId, 'agent_resolved')
    }
  }

  function dropForgottenRecords(): void {
    if (records.size < MAX_EXTERNAL_RECORDS) return
    for (const [key, record] of records) if (!broker.hasRecord(record.brokerRequestId)) records.delete(key)
  }

  const nonceMatches = (record: ExternalRequestRecord, nonce: string | undefined) => record.nonce === undefined || record.nonce === nonce

  return {
    create(payload) {
      const key = externalKey(payload)
      const existing = records.get(key)
      // A Claude ID is derived from the request content, so the same command asked again maps to
      // the same key. Only a still-active record is reused; a finished one is replaced.
      const isClaude = CLAUDE_SOURCES.has(payload.source)
      if (existing && (!isClaude || broker.isRequestActive(existing.brokerRequestId))) {
        // Parallel subagents running the same command do not share this request: Claude Code asks
        // in the terminal instead, so a single click answers exactly one tool call.
        if (isClaude && existing.nonce !== payload.nonce) return { status: 409, body: { error: 'in_use' } }
        return { status: 200, body: { requestId: existing.brokerRequestId } }
      }
      // A new Claude prompt in the same agent scope means any older one was answered in the
      // terminal (Claude Code asks one at a time), so its bubble and hotkeys come down.
      if (isClaude) resolveScope(payload)

      const relayKey = randomId()
      const brokerRequestId = randomId()
      const created = broker.createRequest(payload.source, {
        requestId: brokerRequestId,
        agentId: payload.source,
        sessionId: payload.sessionId,
        generation: 1,
        action: payload.permission,
        ...describeRequest(payload),
        allowedDecisions: ['allow_once', 'deny'],
        responseHandle: { relayKey } satisfies RelayHandle,
      })
      if (!created.ok) return { status: created.error === 'capacity_exceeded' ? 503 : 400, body: { error: created.error } }
      dropForgottenRecords()
      records.set(key, {
        source: payload.source,
        instanceId: payload.instanceId,
        brokerRequestId,
        relayKey,
        ...(payload.nonce ? { nonce: payload.nonce } : {}),
        ...(payload.scope ? { scope: payload.scope } : {}),
      })
      return { status: 201, body: { requestId: brokerRequestId } }
    },

    decision(lookup) {
      const record = records.get(externalKey(lookup))
      if (!record) return { status: 404, body: { error: 'not_found' } }
      if (!nonceMatches(record, lookup.nonce)) return CONFLICT
      const decision = relay.poll(record.relayKey)
      if (decision) return { status: 200, body: decision }
      return broker.isRequestActive(record.brokerRequestId) ? NO_CONTENT : { status: 410, body: { error: 'resolved' } }
    },

    result(payload) {
      const record = records.get(externalKey(payload))
      if (!record || !nonceMatches(record, payload.nonce) || !relay.complete(record.relayKey, payload.decisionId, payload.result)) return CONFLICT
      return NO_CONTENT
    },

    resolved(lookup) {
      const record = records.get(externalKey(lookup))
      if (record) broker.resolveExternally(record.brokerRequestId, 'agent_resolved')
      return NO_CONTENT
    },

    resolvedSession(lookup) {
      resolveScope(lookup)
      return NO_CONTENT
    },
  }
}
