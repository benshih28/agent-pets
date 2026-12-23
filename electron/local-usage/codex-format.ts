import { join } from 'node:path'
import { safeModelId } from '../history/values.ts'
import { asRecord } from '#shared/utils/value-guards.ts'
import { outputCount, parseObject, text, timestamp, token, usageId, type ParsedUsage, type UsageLinePosition, type UsageLogFormat } from './format.ts'

interface TokenCounters {
  /** Provider-reported input including any cached portion (Codex semantics). */
  input: number
  cached: number
  output: number
}

interface CodexState {
  previousTotal: TokenCounters | null
  cwd: string | undefined
  /** token_count events carry no session id; the hook reports this same id, so it is the join key. */
  sessionId: string | undefined
  model: string | undefined
  lastTimestamp: number | undefined
}

// Codex rollout files announce the model on each `turn_context` line (and some
// builds also on `session_meta`); token_count events that follow inherit it.
function codexContextModel(record: Record<string, unknown>): string | undefined {
  if (record.type !== 'turn_context' && record.type !== 'session_meta') return undefined
  const payload = asRecord(record.payload)
  const model = payload ? safeModelId(payload.model) : ''
  return model || undefined
}

function codexSessionCwd(record: Record<string, unknown>): string | undefined {
  if (record.type !== 'session_meta') return undefined
  const payload = asRecord(record.payload)
  return payload ? text(payload.cwd) : undefined
}

// The rollout's thread id: what Codex hooks report as session_id. Newer builds
// write `session_id` next to `id`; both hold the same UUID.
function codexMetaSessionId(record: Record<string, unknown>): string | undefined {
  if (record.type !== 'session_meta') return undefined
  const payload = asRecord(record.payload)
  return payload ? text(payload.session_id) ?? text(payload.id) : undefined
}

// 累計計量：token_count 帶整個 thread 的累計值，本次用量是與前一筆的差。
function meterTokenCount(
  record: Record<string, unknown>,
  { fileKey, lineNumber }: UsageLinePosition,
  state: CodexState,
): ParsedUsage | null {
  if (record.type !== 'event_msg') return null
  const payload = asRecord(record.payload)
  if (!payload || payload.type !== 'token_count') return null
  const info = asRecord(payload.info)
  if (!info || !asRecord(info.last_token_usage)) return null
  const totalUsage = asRecord(info.total_token_usage)
  // last_token_usage is a context snapshot that may repeat on rate-limit-only events, so never treat it as fresh spend when the cumulative counter is present.
  if (!totalUsage) return null
  const current: TokenCounters = {
    input: token(totalUsage.input_tokens),
    cached: token(totalUsage.cached_input_tokens),
    output: outputCount(totalUsage),
  }
  const previous = state.previousTotal
  // Rebase even when no record is produced, or a reset would leave a stale total that every later delta is computed against.
  state.previousTotal = current
  // A drop below the previous cumulative total means compaction or a resumed/forked thread rebased the counter, not a refund:
  // count zero new tokens and rebase, since the post-reset value as fresh spend could spike the total.
  const rawInput = previous ? Math.max(0, current.input - previous.input) : current.input
  // Codex reports cached_input_tokens as a subset of input_tokens (and exposes no cache writes).
  const cacheRead = Math.min(rawInput, previous ? Math.max(0, current.cached - previous.cached) : current.cached)
  const input = rawInput - cacheRead
  const output = previous ? Math.max(0, current.output - previous.output) : current.output
  if (input === 0 && output === 0 && cacheRead === 0) return null

  const occurredAt = timestamp(record.timestamp ?? payload.timestamp, state.lastTimestamp)
  if (occurredAt === undefined) return null
  const stableKey = `line:${fileKey}:${lineNumber}`
  return {
    ...(state.model ? { model: state.model } : {}),
    adapterId: 'codex',
    agentId: 'codex',
    sessionId: text(record.session_id)
      ?? text(record.sessionId)
      ?? text(payload.session_id)
      ?? text(payload.sessionId)
      ?? state.sessionId
      ?? fileKey,
    sourceEventId: usageId('codex', stableKey),
    occurredAt,
    input,
    output,
    cacheRead,
    cacheWrite: 0,
    quality: 'exact',
    dedupeKey: stableKey,
    cwd: state.cwd,
  }
}

export const CODEX_USAGE_FORMAT: UsageLogFormat<CodexState> = {
  provider: 'codex',
  directories: dirs => [join(dirs.codex, 'sessions')],
  datePartitioned: true,
  createState: () => ({ previousTotal: null, cwd: undefined, sessionId: undefined, model: undefined, lastTimestamp: undefined }),
  parseLine(line, position, state) {
    // Codex reports the workspace path only once, on the leading session_meta line; later token_count events inherit it.
    const wantsCwd = (state.cwd === undefined || state.sessionId === undefined) && line.includes('"session_meta"')
    const wantsModel = line.includes('"turn_context"') || (state.model === undefined && line.includes('"session_meta"'))
    if (!wantsCwd && !wantsModel && !line.includes('"token_count"')) return null
    const record = parseObject(line)
    if (!record) return null
    if (wantsCwd) {
      state.cwd = codexSessionCwd(record) ?? state.cwd
      state.sessionId = codexMetaSessionId(record) ?? state.sessionId
    }
    if (wantsModel) state.model = codexContextModel(record) ?? state.model
    state.lastTimestamp = timestamp(record.timestamp, state.lastTimestamp)
    return meterTokenCount(record, position, state)
  },
}
