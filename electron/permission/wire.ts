import type { PermissionDeliveryResult } from '../permission-broker.ts'
import { FAMILY_SOURCES, familySourceSet, type SourceOfFamily } from '#shared/types/agent.ts'
import { isOpaqueId128 as isIdentifier } from '#shared/types/id-patterns.ts'
import { isRecord } from '#shared/utils/value-guards.ts'

// 權限端點收到的 JSON → 已驗證的型別；格式不對一律回 null，由路由轉成 400。

const MAX_PATTERNS = 20
const MAX_PATTERN_LENGTH = 1_000
export type PermissionAdapterSource = SourceOfFamily<'opencode' | 'claude'>
export const PERMISSION_ADAPTER_SOURCES: readonly PermissionAdapterSource[] = Object.freeze([
  ...FAMILY_SOURCES.opencode,
  ...FAMILY_SOURCES.claude,
])
const SOURCES: ReadonlySet<string> = new Set(PERMISSION_ADAPTER_SOURCES)
export const CLAUDE_SOURCES = familySourceSet('claude')
// Claude's hook waits at most this long, so a request must not outlive it.
const MIN_CLAUDE_TTL_SECONDS = 15
const MAX_CLAUDE_TTL_SECONDS = 120
const MAX_CLAUDE_DETAIL_LENGTH = 1_000
const MAX_CLAUDE_PATH_LENGTH = 4_096
// The nonce is required to read or acknowledge a decision, so one click can never answer two tool calls.
const NONCE_PATTERN = /^[a-f0-9]{32,64}$/

export interface CreatePayload {
  source: PermissionAdapterSource
  instanceId: string
  permissionId: string
  sessionId: string
  project?: string
  permission: string
  title?: string
  patterns?: string[]
  detail?: string
  ttlSeconds?: number
  nonce?: string
  scope?: string
  /** Classified against `cwd`; never shown as an absolute path. */
  filePath?: string
  cwd?: string
}

export type SessionLookup = Pick<CreatePayload, 'source' | 'instanceId' | 'scope'>
export type RequestLookup = Pick<CreatePayload, 'source' | 'instanceId' | 'permissionId' | 'nonce'>
export type ResultPayload = RequestLookup & { decisionId: string; result: PermissionDeliveryResult }

function isPermissionSource(value: unknown): value is PermissionAdapterSource {
  return typeof value === 'string' && SOURCES.has(value)
}

export function readCreatePayload(data: unknown): CreatePayload | null {
  if (!isRecord(data)) return null
  if (
    !isPermissionSource(data.source)
    || !isIdentifier(data.instanceId)
    || !isIdentifier(data.permissionId)
    || !isIdentifier(data.sessionId)
  ) return null

  const permission = sanitizeText(data.permission, 80)
  if (!permission) return null
  const title = sanitizeText(data.title, 160)
  const patterns = Array.isArray(data.patterns)
    ? data.patterns.slice(0, MAX_PATTERNS).map((item) => sanitizeText(item, MAX_PATTERN_LENGTH)).filter(Boolean)
    : []
  if (data.patterns !== undefined && !Array.isArray(data.patterns)) return null
  const isClaude = CLAUDE_SOURCES.has(data.source)
  if (isClaude && (typeof data.nonce !== 'string' || !NONCE_PATTERN.test(data.nonce))) return null
  if (isClaude && data.scope !== undefined && !isIdentifier(data.scope)) return null
  const detail = isClaude ? sanitizeText(data.detail, MAX_CLAUDE_DETAIL_LENGTH) : ''
  const filePath = isClaude && typeof data.filePath === 'string' && data.filePath.length <= MAX_CLAUDE_PATH_LENGTH ? data.filePath : undefined
  // The full cwd is kept only for classification; a cut-off cwd could make an outside path look inside.
  const cwd = isClaude && typeof data.project === 'string' && data.project.length <= MAX_CLAUDE_PATH_LENGTH ? data.project : undefined
  const ttlSeconds = isClaude && typeof data.ttlSeconds === 'number' && Number.isFinite(data.ttlSeconds)
    ? Math.min(MAX_CLAUDE_TTL_SECONDS, Math.max(MIN_CLAUDE_TTL_SECONDS, Math.round(data.ttlSeconds)))
    : undefined

  return {
    source: data.source,
    instanceId: data.instanceId,
    permissionId: data.permissionId,
    sessionId: data.sessionId,
    ...(typeof data.project === 'string' ? { project: data.project.slice(0, 512) } : {}),
    permission,
    ...(title ? { title } : {}),
    ...(patterns.length > 0 ? { patterns } : {}),
    ...(detail ? { detail } : {}),
    ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    ...(isClaude ? { nonce: data.nonce as string, scope: typeof data.scope === 'string' ? data.scope : 'main' } : {}),
    ...(filePath ? { filePath } : {}),
    ...(cwd ? { cwd } : {}),
  }
}

export function readSessionLookup(data: unknown): SessionLookup | null {
  if (!isRecord(data)) return null
  if (!isPermissionSource(data.source) || !isIdentifier(data.instanceId)) return null
  if (data.scope !== undefined && !isIdentifier(data.scope)) return null
  return {
    source: data.source,
    instanceId: data.instanceId,
    ...(typeof data.scope === 'string' ? { scope: data.scope } : {}),
  }
}

export function readRequestLookup(data: unknown): RequestLookup | null {
  if (!isRecord(data)) return null
  if (
    !isPermissionSource(data.source)
    || !isIdentifier(data.instanceId)
    || !isIdentifier(data.permissionId)
  ) return null
  return {
    source: data.source,
    instanceId: data.instanceId,
    permissionId: data.permissionId,
    ...(typeof data.nonce === 'string' && NONCE_PATTERN.test(data.nonce) ? { nonce: data.nonce } : {}),
  }
}

export function readResultPayload(data: unknown): ResultPayload | null {
  const lookup = readRequestLookup(data)
  if (!lookup || !isRecord(data)) return null
  if (!isIdentifier(data.decisionId) || !isDeliveryResult(data.result)) return null
  return { ...lookup, decisionId: data.decisionId, result: data.result }
}

function isDeliveryResult(value: unknown): value is PermissionDeliveryResult {
  return value === 'delivered' || value === 'already_resolved' || value === 'rejected'
}

function sanitizeText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
}
