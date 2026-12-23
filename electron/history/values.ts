import { isRunningState, LOCAL_USAGE_SOURCE_BY_ADAPTER, type AgentStatusEvent } from '#shared/types/agent.ts'
import type { HistoryTokenQuality } from '#shared/types/history.ts'
import { isOpaqueId256 } from '#shared/types/id-patterns.ts'
import { DEFAULT_PET_ID } from '#shared/utils/pet-id.ts'
import { MAX_TOKEN_COUNT } from '../event-normalizer.ts'
import { hexDigest, petIdOr, replaceControlChars } from '../safe-values.ts'
import { asInteger } from '../storage/sqlite.ts'

export const DEFAULT_RETENTION_DAYS = 90

export const LOCAL_USAGE_PET_ID = 'local-usage'
const MAX_TEXT_LENGTH = 128
// 佔位值、含空白、`..`、磁碟代號或像本機路徑的字串一律視為未知，避免路徑外洩到 UI 或匯出。
const MODEL_SEGMENT = '[A-Za-z0-9][A-Za-z0-9._:@+-]{0,63}'
const MODEL_ID = new RegExp(`^${MODEL_SEGMENT}(?:/${MODEL_SEGMENT})?$`)
const MAX_MODEL_ID_LENGTH = 96
const PATH_ROOT_SEGMENTS = new Set([
  'users', 'home', 'root', 'var', 'tmp', 'private', 'mnt', 'media', 'opt', 'usr', 'etc', 'volumes', 'library', 'srv',
])
export const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g
const TOOL_NAME_UNSAFE = /[^A-Za-z0-9._:/@+ -]/g
const MAX_TOOL_NAME_LENGTH = 64
const MAX_PROJECT_LABEL_LENGTH = 128

export function safeModelId(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_MODEL_ID_LENGTH || !MODEL_ID.test(value)) return ''
  if (value.includes('..') || /^[A-Za-z]:/.test(value)) return ''
  const slash = value.indexOf('/')
  if (slash >= 0 && PATH_ROOT_SEGMENTS.has(value.slice(0, slash).toLowerCase())) return ''
  return value
}

export function safeCount(value: unknown): number | null {
  const number = asInteger(value, -1)
  return number >= 0 && number <= MAX_TOKEN_COUNT ? number : null
}

export function safeText(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? replaceControlChars(value, ' ').trim().slice(0, MAX_TEXT_LENGTH) : fallback
}

export function safePetId(value: string | undefined): string {
  return petIdOr(value, DEFAULT_PET_ID)
}

export function digest(value: string, length = 24): string {
  return hexDigest(value, length)
}

export function historySessionHash(adapterId: string, agentId: string, sessionId: string, projectId: string): string {
  return digest(`${adapterId}:${agentId}:${sessionId}:${projectId}`)
}

export function historySessionPk(adapterId: string, agentId: string, sessionId: string, projectId: string): string {
  return `${adapterId}:${agentId}:${historySessionHash(adapterId, agentId, sessionId, projectId)}`
}

/**
 * 心跳除了「仍在進行」沒有別的事實，所以每個 session、每天只留一列累計的活動時間，佇列爆量時也先丟它。
 * 沒有讀取端需要逐筆心跳（成功查詢用 state = 'success'，重建加總 active_delta_ms）。
 */
export function isHeartbeatEvent(event: AgentStatusEvent): boolean {
  return isRunningState(event.state)
    && eventTokenUsage(event).quality === 'none'
    && !isOpaqueId256(event.eventId)
    && typeof event.sourceEventId !== 'string'
}

export function isTokenQuality(value: unknown): value is HistoryTokenQuality {
  return value === 'none' || value === 'estimated' || value === 'exact'
}

export function mergeTokenQuality(left: HistoryTokenQuality, right: HistoryTokenQuality): HistoryTokenQuality {
  if (left === 'exact' || right === 'exact') return 'exact'
  if (left === 'estimated' || right === 'estimated') return 'estimated'
  return 'none'
}

export function eventTokenUsage(event: AgentStatusEvent): {
  input: number | null
  output: number | null
  quality: HistoryTokenQuality
} {
  const usage = event.tokenUsage
  if (!usage || (usage.quality !== 'estimated' && usage.quality !== 'exact')) {
    return { input: null, output: null, quality: 'none' }
  }
  return {
    input: safeCount(usage.input),
    output: safeCount(usage.output),
    quality: usage.quality,
  }
}

// events.session_id 存的 agent 是紀錄讀取器記帳用的來源，不是 hook 實際的來源；對照表來自 localUsageSource。
export function localUsageKeySource(adapterId: string, rawSessionId: string): string | null {
  const agent = Object.hasOwn(LOCAL_USAGE_SOURCE_BY_ADAPTER, adapterId)
    ? LOCAL_USAGE_SOURCE_BY_ADAPTER[adapterId as keyof typeof LOCAL_USAGE_SOURCE_BY_ADAPTER]
    : undefined
  return agent ? `${adapterId}:${agent}:${rawSessionId}` : null
}

// 工具參數絕不進歷史紀錄。
export function sanitizeToolName(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(TOOL_NAME_UNSAFE, '').trim().slice(0, MAX_TOOL_NAME_LENGTH)
}

// 只取工作區路徑的最後一段，絕不是完整路徑。
export function sanitizeProjectLabel(value: unknown): string {
  if (typeof value !== 'string') return ''
  const segment = value.split(/[/\\]/).filter(Boolean).pop() ?? ''
  return segment.replace(CONTROL_CHARS, '').trim().slice(0, MAX_PROJECT_LABEL_LENGTH)
}
