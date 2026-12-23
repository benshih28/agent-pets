import type { ParsedUsage, UsageLogFormat } from './format.ts'

export interface UsageParserState {
  readOffset: number
  nextLineNumber: number
  discardingLongLine: boolean
  format: object
}

export function createUsageParserState(format: UsageLogFormat): UsageParserState {
  return { readOffset: 0, nextLineNumber: 1, discardingLongLine: false, format: format.createState() }
}

// UTF-8 位元組數介於 UTF-16 長度的 1～3 倍之間，只有落在灰色地帶才需要 Buffer.byteLength。
function lineTooLong(line: string, maxLineBytes: number): boolean {
  if (line.length > maxLineBytes) return true
  if (line.length * 3 <= maxLineBytes) return false
  return Buffer.byteLength(line, 'utf8') > maxLineBytes
}

// parse(a ++ b) = parse(b, parse(a))：呼叫端每次都從 state.readOffset 起給位元組，結果與切點無關。
export function parseUsageChunk(
  format: UsageLogFormat,
  fileKey: string,
  bytes: Buffer,
  chunkStartOffset: number,
  maxLineBytes: number,
  state: UsageParserState,
): ParsedUsage[] {
  const records = new Map<string, ParsedUsage>()
  let cursor = 0
  let absoluteOffset = chunkStartOffset

  if (state.discardingLongLine) {
    const newline = bytes.indexOf(0x0a)
    if (newline < 0) {
      state.readOffset = chunkStartOffset + bytes.length
      return []
    }
    cursor = newline + 1
    absoluteOffset += cursor
    state.nextLineNumber += 1
    state.discardingLongLine = false
  }

  while (cursor < bytes.length) {
    const newline = bytes.indexOf(0x0a, cursor)
    if (newline < 0) break
    let end = newline
    if (end > cursor && bytes[end - 1] === 0x0d) end -= 1
    const lineBytes = bytes.subarray(cursor, end)
    if (lineBytes.length <= maxLineBytes) {
      const line = lineBytes.toString('utf8')
      // 無效 UTF-8 解碼成 U+FFFD 後會變長，解碼後要再量一次。
      const parsed = line && !lineTooLong(line, maxLineBytes)
        ? format.parseLine(line, { fileKey, lineNumber: state.nextLineNumber }, state.format)
        : null
      if (parsed) records.set(parsed.dedupeKey, parsed)
    }
    state.nextLineNumber += 1
    cursor = newline + 1
    absoluteOffset = chunkStartOffset + cursor
  }

  const remainingBytes = bytes.length - cursor
  // 結尾的 \r 可能是 CRLF 的前半，不算行長；否則剛好等於上限的行會因切點而被丟掉。
  const lineLength = remainingBytes - (bytes[bytes.length - 1] === 0x0d ? 1 : 0)
  if (lineLength > maxLineBytes) {
    state.discardingLongLine = true
    state.readOffset = chunkStartOffset + bytes.length
  } else {
    state.readOffset = absoluteOffset
  }
  return [...records.values()]
}
