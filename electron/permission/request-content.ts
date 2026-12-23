import { isOpaqueId128 as isIdentifier } from '#shared/types/id-patterns.ts'
import { PERMISSION_DEFAULT_TTL_SECONDS, type PermissionDecisionValue, type PermissionRisk } from '#shared/types/permission.ts'
import { isRecord } from '#shared/utils/value-guards.ts'
import { redactSensitiveText } from '../permission-redact.ts'

const DEFAULT_TTL_MS = PERMISSION_DEFAULT_TTL_SECONDS * 1000
const MIN_TTL_MS = 15_000
const MAX_TTL_MS = 300_000
const MAX_ACTION_LENGTH = 80
const MAX_DESCRIPTION_LENGTH = 280
const MAX_DETAIL_ITEMS = 5
const MAX_DETAIL_LENGTH = 120

export interface PermissionRequestInput {
  requestId: string
  agentId: string
  sessionId: string
  projectId?: string
  generation: number
  action: string
  description: string
  details?: ReadonlyArray<string>
  risk?: PermissionRisk
  network?: boolean
  ttlMs?: number
  allowedDecisions?: ReadonlyArray<PermissionDecisionValue>
  responseHandle: unknown
}

export type PermissionRequestIdentity = Pick<PermissionRequestInput, 'requestId' | 'agentId' | 'sessionId' | 'projectId' | 'generation' | 'responseHandle'>

/** 已去除敏感內容、截到顯示上限的請求內容。 */
export interface PermissionRequestContent {
  action: string
  description: string
  details: ReadonlyArray<string>
  truncatedChars: number
  truncated: boolean
  risk: PermissionRisk
  network: boolean
  allowedDecisions: ReadonlyArray<PermissionDecisionValue>
  ttlMs: number
}

// 雙向控制字元會倒轉指令的顯示順序，零寬字元看不見；換成看得見的代碼，核准的人才知道它們在那裡。
const HIDDEN_CHARACTERS = /[\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f]/g

function revealHidden(text: string): string {
  return text.replace(HIDDEN_CHARACTERS, character => `<U+${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}>`)
}

function sanitizeText(
  value: unknown,
  maxLength: number,
): { value: string; truncated: boolean; omitted: number } {
  if (typeof value !== 'string') return { value: '', truncated: false, omitted: 0 }
  const normalized = revealHidden(redactSensitiveText(value
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()))
  return {
    value: normalized.slice(0, maxLength),
    truncated: normalized.length > maxLength,
    omitted: Math.max(0, normalized.length - maxLength),
  }
}

export function isDecision(value: unknown): value is PermissionDecisionValue {
  return value === 'allow_once' || value === 'deny'
}

function isRisk(value: unknown): value is PermissionRisk {
  return value === 'low' || value === 'medium' || value === 'high' || value === 'unknown'
}

// Fail-closed: a level added later (or `unknown`) is excluded from hotkeys by default.
export function isHotkeyRisk(risk: PermissionRisk): boolean {
  return risk === 'low' || risk === 'medium'
}

function clampTtl(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TTL_MS
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Math.round(value)))
}

export function readRequestIdentity(input: unknown): PermissionRequestIdentity | null {
  if (!isRecord(input)) return null
  const { requestId, agentId, sessionId, projectId, generation, responseHandle, allowedDecisions } = input as Partial<PermissionRequestInput>
  if (
    !isIdentifier(requestId)
    || !isIdentifier(agentId)
    || !isIdentifier(sessionId)
    || (projectId !== undefined && !isIdentifier(projectId))
    || !Number.isSafeInteger(generation)
    || generation! < 1
    || responseHandle === undefined
    || responseHandle === null
    || (allowedDecisions !== undefined && !Array.isArray(allowedDecisions))
  ) return null
  return { requestId, agentId, sessionId, ...(projectId ? { projectId } : {}), generation: generation!, responseHandle }
}

export function readRequestContent(
  input: unknown,
  permissionModes: ReadonlySet<PermissionDecisionValue>,
): { ok: true; value: PermissionRequestContent } | { ok: false; error: 'invalid_request' | 'capability_denied' } {
  const candidate = input as Partial<PermissionRequestInput>
  const requestedDecisions = candidate.allowedDecisions ?? [...permissionModes]
  if (
    !requestedDecisions.every(isDecision)
    || new Set(requestedDecisions).size !== requestedDecisions.length
  ) {
    return { ok: false, error: 'invalid_request' }
  }
  const supportedDecisions = requestedDecisions.filter((value) => permissionModes.has(value))
  if (supportedDecisions.length === 0) return { ok: false, error: 'capability_denied' }

  const action = sanitizeText(candidate.action, MAX_ACTION_LENGTH)
  const description = sanitizeText(candidate.description, MAX_DESCRIPTION_LENGTH)
  if (!action.value || !description.value) return { ok: false, error: 'invalid_request' }
  const rawDetails = Array.isArray(candidate.details) ? candidate.details : []
  const details: string[] = []
  let truncatedChars = action.omitted + description.omitted
  let detailsTruncated = false
  rawDetails.forEach((item, index) => {
    const cleaned = sanitizeText(item, MAX_DETAIL_LENGTH)
    if (index >= MAX_DETAIL_ITEMS) {
      detailsTruncated = true
      truncatedChars += typeof item === 'string' ? item.length : 0
      return
    }
    if (!cleaned.value) return
    details.push(cleaned.value)
    truncatedChars += cleaned.omitted
    if (cleaned.truncated) detailsTruncated = true
  })

  const risk: PermissionRisk = isRisk(candidate.risk) ? candidate.risk : 'unknown'
  const truncated = action.truncated || description.truncated || detailsTruncated
  // A risky request whose arguments were cut off cannot be approved here: the user would be
  // allowing text they never saw.
  const allowedDecisions = Object.freeze(truncated && !isHotkeyRisk(risk)
    ? supportedDecisions.filter((value) => value !== 'allow_once')
    : supportedDecisions)
  if (allowedDecisions.length === 0) return { ok: false, error: 'capability_denied' }

  return {
    ok: true,
    value: {
      action: action.value,
      description: description.value,
      details: Object.freeze(details),
      truncatedChars,
      truncated,
      risk,
      network: candidate.network === true,
      allowedDecisions,
      ttlMs: clampTtl(candidate.ttlMs),
    },
  }
}
