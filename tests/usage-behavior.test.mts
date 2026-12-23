import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { ParsedUsage } from '../electron/local-usage/format.ts'
import { createUsageParserState, parseUsageChunk } from '../electron/local-usage/incremental.ts'
import { createQuotaService } from '../electron/quota/service.ts'
import { QUOTA_SOURCES } from '../electron/quota/sources.ts'
import { parseWholeUsage, USAGE_FORMATS } from './support/usage-parse.mts'
import { tempDirectory } from './support/temp-dir.mts'

// sourceEventId 是寫進 History 的去重鍵，改了就會重複計量。
test('parsed records keep the exact ids and fields written to History', () => {
  const at = '2026-08-13T01:00:00.000Z'
  const claude = parseWholeUsage('claude-code', 'file-key', [
    JSON.stringify({ type: 'assistant', timestamp: at, sessionId: 's', cwd: '/w', requestId: 'r', message: { id: 'm', model: 'claude-opus-4-5', usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } } }),
    JSON.stringify({ type: 'assistant', timestamp: at, message: { usage: { input_tokens: 5 } } }),
  ].join('\n'), 4_096)
  const codex = parseWholeUsage('codex', 'file-key', [
    JSON.stringify({ type: 'session_meta', payload: { id: 'thread', cwd: '/w' } }),
    JSON.stringify({ type: 'event_msg', timestamp: at, payload: { type: 'token_count', info: { last_token_usage: {}, total_token_usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 0, reasoning_output_tokens: 2 } } } }),
  ].join('\r\n'), 4_096)
  assert.deepEqual([...claude, ...codex], [
    { model: 'claude-opus-4-5', adapterId: 'claude-code', agentId: 'claude', sessionId: 's', sourceEventId: '9cec4cdb41287278a5583f1dd10700e0337a9a0142c33418', occurredAt: Date.parse(at), input: 1, output: 2, cacheRead: 3, cacheWrite: 4, quality: 'exact', dedupeKey: 'message:m:r', cwd: '/w' },
    { adapterId: 'claude-code', agentId: 'claude', sessionId: 'file-key', sourceEventId: '6152e91805da51c28e31db5da0f28db40f80ed01817a7fc6', occurredAt: Date.parse(at), input: 5, output: 0, cacheRead: 0, cacheWrite: 0, quality: 'exact', dedupeKey: 'line:file-key:2', cwd: undefined },
    { adapterId: 'codex', agentId: 'codex', sessionId: 'thread', sourceEventId: '0d57de09b46e2bb34967e35a42cbca7f0deb150bc821cec5', occurredAt: Date.parse(at), input: 6, output: 2, cacheRead: 4, cacheWrite: 0, quality: 'exact', dedupeKey: 'line:file-key:2', cwd: '/w' },
  ])
})

function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 0x1_0000_0000
  }
}

// parse(a ++ b) = parse(b, parse(a))：含 CRLF、超長行、剛好等於上限的行、多位元組字元與未完行。
test('any chunking parses the same records and resume state as one pass, at the line-length limit', () => {
  const MAX = 300
  const random = seededRandom(20_261_223)
  const pick = <T,>(values: T[]): T => values[Math.floor(random() * values.length)]!
  for (let caseIndex = 0; caseIndex < 600; caseIndex += 1) {
    const provider = caseIndex % 2 === 0 ? 'codex' : 'claude-code'
    let total = 0
    let content = ''
    const count = 1 + Math.floor(random() * 7)
    for (let index = 0; index < count; index += 1) {
      total += 1 + Math.floor(random() * 9)
      let line = provider === 'codex'
        ? pick([
            JSON.stringify({ type: 'session_meta', payload: { id: 't', cwd: '/工作' } }),
            JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5' } }),
            JSON.stringify({ type: 'event_msg', timestamp: 1_800_000_000 + index, payload: { type: 'token_count', info: { last_token_usage: {}, total_token_usage: { input_tokens: total } } } }),
          ])
        : JSON.stringify({ type: 'assistant', timestamp: 1_800_000_000 + index, message: { id: `m${index % 3}`, usage: { input_tokens: total }, content: '字' } })
      const target = pick([0, MAX - 1, MAX, MAX + 1, MAX * 2])
      const pad = target - Buffer.byteLength(line)
      if (pad > 0) line += ' '.repeat(pad)
      content += line + pick(['\n', '\r\n'])
    }
    if (random() < 0.3) content = content.slice(0, -1 - Math.floor(random() * 20))
    const bytes = Buffer.from(content)

    const parse = (nextEnd: (from: number) => number) => {
      const format = USAGE_FORMATS[provider]
      const state = createUsageParserState(format)
      const records = new Map<string, ParsedUsage>()
      let end = 0
      while (end < bytes.length) {
        end = Math.min(bytes.length, nextEnd(end))
        const start = state.readOffset
        for (const record of parseUsageChunk(format, 'k', bytes.subarray(start, end), start, MAX, state)) records.set(record.dedupeKey, record)
      }
      return { records: [...records.values()], state }
    }
    const whole = parse(() => bytes.length)
    for (let round = 0; round < 3; round += 1) {
      assert.deepEqual(parse(from => from + 1 + Math.floor(random() * (round === 0 ? 3 : 200))), whole, `case ${caseIndex} round ${round}`)
    }
  }
})

test('concurrent quota requests share one fetch, and a forced refresh inside the cooldown is throttled', async () => {
  let calls = 0
  let release = () => {}
  const service = createQuotaService({
    sources: [{
      fetch: () => {
        calls += 1
        return new Promise(resolve => { release = () => resolve({ id: 'codex', name: 'Codex', windows: [] }) })
      },
    }],
    now: () => Date.now(),
  })
  const first = service.getUsage(false)
  const second = service.getUsage(true)
  release()
  assert.strictEqual(await first, await second)
  assert.equal((await service.getUsage(true)).throttled?.retryInSec, 10)
  assert.equal(calls, 1)
})

test('the Claude CLI reading is used when present and the API is the fallback when it cannot run', { skip: process.platform === 'win32' || process.platform === 'darwin' }, async t => {
  const root = tempDirectory(t, 'agent-pets-cli-')
  const saved = { ...process.env }
  const originalFetch = globalThis.fetch
  t.after(() => { process.env = saved; globalThis.fetch = originalFetch })
  process.env = { HOME: root, PATH: root, CODEX_HOME: root, CLAUDE_CONFIG_DIR: root, CLAUDE_CODE_OAUTH_TOKEN: 'token', ANTHROPIC_API_KEY: 'blocked' }
  globalThis.fetch = (async () => new Response(JSON.stringify({ five_hour: { utilization: 80 } }))) as typeof fetch
  const claude = async () => {
    const service = createQuotaService({ sources: Object.values(QUOTA_SOURCES), now: () => Date.now() })
    return (await service.getUsage()).providers.find(entry => entry.id === 'claude')!
  }
  const binary = path.join(root, 'claude')
  const script = (body: string) => fs.writeFileSync(binary, `#!/bin/sh\n${body}\n`, { mode: 0o755 })

  script(`[ -z "$ANTHROPIC_API_KEY" ] && echo '{"result":"Current session: 7% used"}'`)
  assert.equal((await claude()).windows[0]?.usedPercent, 7)
  script('exit 1')
  assert.equal((await claude()).windows[0]?.usedPercent, 80)
  script(`echo '{"is_error":true,"result":"Please run /login"}'`)
  assert.equal((await claude()).errorKind, 'expired')
})
