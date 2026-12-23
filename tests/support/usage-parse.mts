import { CLAUDE_USAGE_FORMAT } from '../../electron/local-usage/claude-format.ts'
import { CODEX_USAGE_FORMAT } from '../../electron/local-usage/codex-format.ts'
import type { ParsedUsage, UsageLogFormat, UsageProvider } from '../../electron/local-usage/format.ts'
import { createUsageParserState, parseUsageChunk } from '../../electron/local-usage/incremental.ts'

export const USAGE_FORMATS: Record<UsageProvider, UsageLogFormat> = {
  'codex': CODEX_USAGE_FORMAT,
  'claude-code': CLAUDE_USAGE_FORMAT,
}

/** 一次讀完整檔，含沒有換行結尾的最後一行。 */
export function parseWholeUsage(provider: UsageProvider, fileKey: string, content: string, maxLineBytes: number): ParsedUsage[] {
  const format = USAGE_FORMATS[provider]
  return parseUsageChunk(format, fileKey, Buffer.from(`${content}\n`), 0, maxLineBytes, createUsageParserState(format))
}
