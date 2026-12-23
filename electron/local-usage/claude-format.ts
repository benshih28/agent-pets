import { join } from 'node:path'
import { safeModelId } from '../history/values.ts'
import { MAX_TOKEN_COUNT } from '../event-normalizer.ts'
import { asRecord } from '#shared/utils/value-guards.ts'
import { outputCount, parseObject, text, timestamp, token, tokenSum, usageId, type ParsedUsage, type UsageLogFormat } from './format.ts'

function claudeUsage(
  record: Record<string, unknown>,
  message: Record<string, unknown>,
  usage: Record<string, unknown>,
  fileKey: string,
  lineNumber: number,
  inheritedAt: number | undefined,
): ParsedUsage | null {
  // Fresh input only: cache reads are re-sent context (often >90% of a long session) and cache writes are reported separately; folding them in would inflate the total.
  const input = token(usage.input_tokens)
  const cacheRead = token(usage.cache_read_input_tokens)
  const topLevelCacheCreation = token(usage.cache_creation_input_tokens)
  const cacheCreation = asRecord(usage.cache_creation)
  const cacheCreationNested = cacheCreation
    ? tokenSum(cacheCreation, ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'])
    : 0
  const output = outputCount(usage)
  const cacheWrite = Math.min(MAX_TOKEN_COUNT, cacheCreationNested || topLevelCacheCreation)
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null

  const sessionId = text(record.session_id) ?? text(record.sessionId) ?? fileKey
  const messageId = text(message.id)
  const requestId = text(record.request_id) ?? text(record.requestId) ?? text(message.request_id)
  const stableKey = messageId
    ? `message:${messageId}:${requestId ?? ''}`
    : `line:${fileKey}:${lineNumber}`
  const occurredAt = timestamp(record.timestamp ?? message.timestamp, inheritedAt)
  if (occurredAt === undefined) return null
  const model = safeModelId(message.model)
  return {
    ...(model ? { model } : {}),
    adapterId: 'claude-code',
    agentId: 'claude',
    sessionId,
    sourceEventId: usageId('claude-code', stableKey),
    occurredAt,
    input,
    output,
    cacheRead,
    cacheWrite,
    quality: 'exact',
    dedupeKey: stableKey,
    cwd: text(record.cwd),
  }
}

interface ClaudeState {
  lastTimestamp: number | undefined
}

// 逐訊息計量：同一 message id 的串流記錄帶累計值，由去重鍵讓最後一筆勝出。
export const CLAUDE_USAGE_FORMAT: UsageLogFormat<ClaudeState> = {
  provider: 'claude-code',
  directories: dirs => [join(dirs.claude, 'projects'), join(dirs.claude, 'transcripts')],
  datePartitioned: false,
  createState: () => ({ lastTimestamp: undefined }),
  parseLine(line, { fileKey, lineNumber }, state) {
    if (!line.includes('"assistant"') || !line.includes('"usage"')) return null
    const record = parseObject(line)
    if (record?.type !== 'assistant') return null
    const message = asRecord(record.message)
    const usage = asRecord(message?.usage)
    if (!message || !usage) return null
    const parsed = claudeUsage(record, message, usage, fileKey, lineNumber, state.lastTimestamp)
    if (parsed) state.lastTimestamp = parsed.occurredAt
    return parsed
  },
}
