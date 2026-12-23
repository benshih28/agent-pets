import { MAX_TOKEN_COUNT } from '../event-normalizer.ts'
import { hexDigest } from '../safe-values.ts'
import { asRecord } from '#shared/utils/value-guards.ts'
import type { HistoryTokenUsageRecord } from '#shared/types/history.ts'

/** 寫進 History 去重鍵與檔案鍵的字串，改名等於重新計量。 */
export type UsageProvider = 'codex' | 'claude-code'

export interface ParsedUsage extends HistoryTokenUsageRecord {
  dedupeKey: string
  cwd?: string
}

export interface LocalUsageConfigDirs {
  claude: string
  codex: string
}

export interface UsageLinePosition {
  fileKey: string
  lineNumber: number
}

// 用 method 語法，讓不同 State 的格式能放進同一張 registry。
export interface UsageLogFormat<State extends object = object> {
  readonly provider: UsageProvider
  directories(configDirs: LocalUsageConfigDirs): string[]
  /** 目錄依 YYYY/MM/DD 分層，走訪時可略過過期的日期。 */
  readonly datePartitioned: boolean
  /** 跨行狀態。只能整欄替換、不可就地修改巢狀值：快取用淺拷貝留快照。 */
  createState(): State
  parseLine(line: string, position: UsageLinePosition, state: State): ParsedUsage | null
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, 256) : undefined
}

export function token(value: unknown): number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
    && value <= MAX_TOKEN_COUNT
    ? value
    : 0
}

export function tokenSum(value: Record<string, unknown>, fields: string[]): number {
  return Math.min(MAX_TOKEN_COUNT, fields.reduce((sum, field) => sum + token(value[field]), 0))
}

export function outputCount(value: Record<string, unknown>): number {
  const output = token(value.output_tokens)
  return output > 0 ? output : token(value.reasoning_output_tokens)
}

const MAX_TIMESTAMP = Date.UTC(9999, 0)

// No file-mtime fallback: it moves on every append, so a record dated by it would slip past the History cutoff and be re-counted.
// Undated lines inherit the latest real timestamp earlier in the same file (JSONL is append-only); with none, the record is dropped.
export function timestamp(value: unknown, fallback: number | undefined): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Some JSONL producers use Unix seconds while others use milliseconds.
    const milliseconds = value < 100_000_000_000 ? value * 1_000 : value
    // 微秒或奈秒會變成幾萬年後，或根本不是日期。
    return milliseconds < MAX_TIMESTAMP ? milliseconds : fallback
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

export function parseObject(line: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(line))
  } catch {
    return null
  }
}

export function usageId(provider: UsageProvider, stableKey: string): string {
  return hexDigest(`agent-pets:${provider}:${stableKey}`, 48)
}
