import assert from 'node:assert/strict'
import test from 'node:test'
import { INTEGRATION_TEST_EVENT, TURN_END_EVENT, type AgentState, type AgentStatusEvent } from '#shared/types/agent.ts'
import { PLUGIN_TURN_LIMIT, type PluginTurn, type PluginTurnResult } from '#shared/types/plugin-data.ts'
import { createTurnLedger, TURN_GRACE_MS, TURN_SESSION_LIMIT, type TurnLedger } from '../electron/plugin-data/turns.ts'
import { seededRandom } from './support/seeded.mts'

const T0 = 1_700_000_000_000
const SECOND = 1_000
const MINUTE = 60 * SECOND

type Agent = Pick<AgentStatusEvent, 'adapterId' | 'source'>
const CLAUDE: Agent = { adapterId: 'claude-code', source: 'claude' }
const CODEX: Agent = { adapterId: 'codex', source: 'codex' }
const OPENCODE: Agent = { adapterId: 'opencode', source: 'opencode-cli' }

function harness(agent: Agent = CLAUDE) {
  const clock = { now: T0 }
  let changes = 0
  const ledger = createTurnLedger({ now: () => clock.now, onChanged: () => { changes += 1 } })
  const send = (seconds: number, state: AgentState, originalEvent?: string, overrides: Partial<AgentStatusEvent> = {}) => {
    clock.now = T0 + seconds * SECOND
    ledger.record({ ...agent, sessionId: 's1', state, timestamp: clock.now, ...(originalEvent ? { originalEvent } : {}), ...overrides })
  }
  const end = (seconds: number, reason: 'completed' | 'interrupted', endedAtSeconds: number, sessionId = 's1') => {
    clock.now = T0 + seconds * SECOND
    ledger.end({ ...agent, sessionId }, { reason, endedAt: T0 + endedAtSeconds * SECOND })
  }
  return { clock, ledger, send, end, changes: () => changes, turns: () => brief(ledger) }
}

function all(ledger: TurnLedger, cursor?: unknown): PluginTurnResult {
  const result = ledger.list(cursor)
  assert.ok(!('ok' in result))
  return result
}

const seconds = (at: number | null) => at === null ? null : (at - T0) / SECOND
const brief = (ledger: TurnLedger) => all(ledger).rows.map(row => [row.outcome, seconds(row.startedAt), seconds(row.endedAt)])

test('Claude: an ordinary turn, a permission wait and a failure', () => {
  const h = harness()
  h.send(0, 'idle', 'SessionStart')
  h.send(1, 'thinking', 'UserPromptSubmit')
  h.send(2, 'tool-running', 'PreToolUse')
  h.send(3, 'waiting-permission', 'PermissionRequest')
  h.send(60, 'thinking', 'PostToolUse')
  h.send(61, 'success', 'Stop')
  h.send(130, 'waiting-input', 'Notification')
  h.send(200, 'thinking', 'UserPromptSubmit')
  h.send(210, 'error', 'StopFailure')
  assert.deepEqual(h.turns(), [['success', 1, 61], ['error', 200, 210]])
  assert.deepEqual(all(h.ledger).rows[0], { seq: 1, agent: 'claude', outcome: 'success', startedAt: T0 + SECOND, endedAt: T0 + 61 * SECOND })
  assert.equal(h.changes(), 2)
})

test('Claude: Esc is settled from the transcript with the recorded time, and the dispatched idle adds nothing', () => {
  const h = harness()
  h.send(0, 'thinking', 'UserPromptSubmit')
  h.send(3, 'tool-running', 'PreToolUse')
  h.end(12, 'interrupted', 4)
  h.send(12, 'idle', TURN_END_EVENT)
  h.send(13, 'thinking', 'PostToolUse')
  h.end(14, 'completed', 14)
  assert.deepEqual(h.turns(), [['interrupted', 0, 4]])
})

test('Claude: automatic compaction stays inside the turn; manual compaction is not a turn', () => {
  const h = harness()
  h.send(0, 'thinking', 'UserPromptSubmit')
  h.send(10, 'thinking', 'PreCompact')
  h.send(20, 'idle', 'SessionStart')
  h.send(21, 'thinking', 'PostCompact')
  h.send(30, 'success', 'Stop')
  h.send(40, 'thinking', 'PreCompact')
  h.send(50, 'idle', 'SessionStart')
  h.send(51, 'idle', 'PostCompact')
  h.send(52, 'thinking', 'PreCompact')
  h.send(60, 'idle', TURN_END_EVENT)
  h.send(70, 'thinking', 'PreCompact')
  h.send(71, 'thinking', 'PostCompact')
  h.send(80, 'thinking', 'UserPromptSubmit')
  h.send(90, 'success', 'Stop')
  assert.deepEqual(h.turns(), [['success', 0, 30], ['success', 80, 90]], 'nor is compaction while idle')
})

test('SessionEnd interrupts a running turn, and later stragglers do not reopen or duplicate it', () => {
  const h = harness()
  h.send(0, 'thinking', 'UserPromptSubmit')
  h.send(5, 'offline', 'SessionEnd')
  h.send(6, 'tool-running', 'PreToolUse')
  h.send(7, 'success', 'Stop')
  h.send(20, 'thinking', 'UserPromptSubmit')
  h.send(21, 'success', 'Stop')
  h.send(25, 'offline', 'SessionEnd')
  h.send(29, 'success', 'Stop')
  h.end(40, 'completed', 40)
  assert.deepEqual(h.turns(), [['interrupted', 0, 5], ['success', 20, 21]])
})

test('Codex: a lost Stop is settled from the transcript, and a very late Stop is still a duplicate', () => {
  const h = harness(CODEX)
  h.send(0, 'thinking', 'UserPromptSubmit')
  h.end(10, 'completed', 2)
  h.send(10, 'idle', TURN_END_EVENT)
  h.send(14, 'success', 'Stop')
  assert.deepEqual(h.turns(), [['success', 0, 2]])
  assert.equal(all(h.ledger).rows[0]?.agent, 'codex')
})

test('a new prompt always starts a turn, even right after the last one or over an unfinished one', () => {
  const h = harness(CODEX)
  h.send(0, 'thinking', 'UserPromptSubmit')
  h.send(3, 'success', 'Stop')
  h.send(4, 'thinking', 'UserPromptSubmit')
  h.send(5, 'success', 'Stop')
  h.send(6, 'thinking', 'UserPromptSubmit')
  h.send(9, 'thinking', 'UserPromptSubmit')
  h.send(12, 'success', 'Stop')
  assert.deepEqual(h.turns(), [['success', 0, 3], ['success', 4, 5], ['interrupted', 6, 6], ['success', 9, 12]])
})

test('OpenCode: idle is the normal end, and an error followed by idle is one failed turn', () => {
  const h = harness(OPENCODE)
  h.send(0, 'idle', 'session.idle')
  h.send(10, 'thinking', 'session.status')
  h.send(12, 'tool-running', 'tool.execute.before')
  h.send(15, 'thinking', 'tool.execute.after')
  h.send(20, 'idle', 'session.status')
  h.send(20, 'idle', 'session.idle')
  h.send(40, 'thinking', 'session.status')
  h.send(45, 'error', 'session.error')
  h.send(45, 'idle', 'session.idle')
  assert.deepEqual(h.turns(), [['success', 10, 20], ['error', 40, 45]])
})

test('two sessions run in parallel, and the same id under another agent is another session', () => {
  const h = harness()
  h.send(0, 'thinking', 'UserPromptSubmit')
  h.send(1, 'thinking', 'UserPromptSubmit', { sessionId: 's2' })
  h.send(2, 'thinking', 'UserPromptSubmit', { ...CODEX })
  h.send(3, 'thinking', 'UserPromptSubmit', { adapterId: 'generic-http' })
  h.send(10, 'success', 'Stop')
  h.send(11, 'error', 'StopFailure', { sessionId: 's2' })
  h.send(12, 'success', 'Stop', { ...CODEX })
  h.send(13, 'success', 'Stop', { adapterId: 'generic-http' })
  assert.deepEqual(h.turns(), [['success', 0, 10], ['error', 1, 11], ['success', 2, 12], ['success', 3, 13]])
  assert.deepEqual(all(h.ledger).rows.map(row => row.agent), ['claude', 'claude', 'codex', 'other'])
})

test('results without a visible turn are recorded once per grace period with no start', () => {
  const h = harness()
  h.send(0, 'success', 'Stop')
  h.send(TURN_GRACE_MS / SECOND, 'success', 'Stop')
  h.send(TURN_GRACE_MS / SECOND + 0.001, 'error', 'StopFailure')
  h.send(100, 'idle')
  h.send(110, 'offline')
  h.end(120, 'completed', 120)
  assert.deepEqual(h.turns(), [['success', null, 0], ['error', null, 5.001]])
})

test('waiting for input neither starts nor ends a turn', () => {
  const h = harness()
  h.send(0, 'waiting-input', 'Notification')
  h.send(10, 'idle')
  h.send(20, 'thinking', 'UserPromptSubmit')
  h.send(21, 'waiting-input', 'Notification')
  h.send(21 + 14 * 60, 'thinking', 'Notification')
  h.send(870, 'success', 'Stop')
  assert.deepEqual(h.turns(), [['success', 20, 870]])
})

test('however long a tool or a permission takes, it stays one turn; a turn that never ended stops at its last event', () => {
  for (const state of ['thinking', 'tool-running', 'waiting-permission', 'waiting-input'] as const) {
    const h = harness()
    h.send(0, 'thinking', 'UserPromptSubmit')
    h.send(1, state)
    h.send(9_000, 'thinking', 'PostToolUse')
    h.send(9_001, 'success', 'Stop')
    assert.deepEqual(h.turns(), [['success', 0, 9_001]], state)
  }
  const killed = harness()
  killed.send(0, 'thinking', 'UserPromptSubmit')
  killed.send(5, 'tool-running', 'PreToolUse')
  killed.send(90_000, 'thinking', 'UserPromptSubmit')
  assert.deepEqual(killed.turns(), [['interrupted', 0, 5]])
})

test('a start counts as seen only when the session was known to be at rest just before', () => {
  const opening = (prepare: (h: ReturnType<typeof harness>) => void, at: number) => {
    const h = harness(OPENCODE)
    prepare(h)
    h.send(at, 'thinking', 'session.status')
    h.send(at + 1, 'idle', 'session.idle')
    return h.turns().at(-1)
  }
  assert.deepEqual(opening(() => undefined, 10), ['success', null, 11], 'the app may have started mid-turn')
  assert.deepEqual(opening(() => undefined, 15 * 60), ['success', null, 901])
  assert.deepEqual(opening(() => undefined, 15 * 60 + 1), ['success', 901, 902], 'silent for longer than any turn may be')
  assert.deepEqual(opening(h => h.send(0, 'idle'), 10), ['success', 10, 11])
  assert.deepEqual(opening(h => { h.send(0, 'success'); h.send(3, 'thinking') }, 10), ['success', null, 11], 'the real start fell inside the grace period')
})

test('test events, unknown sessions and SessionStart leave no trace', () => {
  const h = harness()
  h.send(0, 'thinking', INTEGRATION_TEST_EVENT)
  h.send(1, 'offline', INTEGRATION_TEST_EVENT)
  h.send(2, 'thinking', 'UserPromptSubmit', { sessionId: 'unknown' })
  h.send(3, 'success', 'Stop', { sessionId: 'unknown' })
  h.send(4, 'idle', 'SessionStart')
  h.send(5, 'tool-running', 'constructor')
  h.send(6, 'success', 'Stop')
  assert.deepEqual(h.turns(), [['success', null, 6]])
})

test('the recorded end time never leaves the turn', () => {
  const h = harness()
  h.send(10, 'thinking', 'UserPromptSubmit')
  h.end(20, 'completed', 9)
  h.send(30, 'thinking', 'UserPromptSubmit')
  h.end(40, 'interrupted', 9_999)
  assert.deepEqual(h.turns(), [['success', 10, 10], ['interrupted', 30, 40]])
})

test('a clock set back does not extend the grace period or make turns overlap', () => {
  const h = harness(OPENCODE)
  h.send(0, 'idle')
  h.send(3_600, 'success')
  h.send(10, 'thinking')
  h.send(20, 'idle')
  assert.deepEqual(h.turns(), [['success', null, 3_600], ['success', 3_600, 3_600]])
})

test('list treats the cursor as untrusted and pages from it', () => {
  const h = harness()
  const empty = all(h.ledger)
  assert.deepEqual([empty.oldestSeq, empty.latestSeq, empty.rows], [1, 0, []])
  for (let turn = 0; turn < 3; turn += 1) h.send(turn * 10, 'success', 'Stop')
  const { epoch } = all(h.ledger)
  const seqs = (cursor?: unknown) => all(h.ledger, cursor).rows.map(row => row.seq)
  assert.deepEqual(seqs({ epoch, after: 0 }), [1, 2, 3])
  assert.deepEqual(seqs({ epoch, after: 2 }), [3])
  assert.deepEqual(seqs({ epoch, after: 3 }), [])
  assert.deepEqual(seqs({ epoch: 'an earlier run', after: 999 }), [1, 2, 3])
  for (const cursor of [
    null, 0, '', [], {}, { epoch }, { after: 1 }, { epoch: 1, after: 1 }, { epoch, after: '1' }, { epoch, after: -1 },
    { epoch, after: 1.5 }, { epoch, after: NaN }, { epoch, after: Infinity }, { epoch, after: 2 ** 53 }, { epoch, after: 4 },
    { epoch: 'an earlier run', after: -1 },
  ]) assert.deepEqual(h.ledger.list(cursor), { ok: false, error: 'invalid_request' }, JSON.stringify(cursor))
  all(h.ledger).rows.length = 0
  assert.throws(() => { (all(h.ledger).rows[0] as { seq: number }).seq = 9 }, TypeError)
  assert.deepEqual(seqs(), [1, 2, 3])
  assert.notEqual(all(harness().ledger).epoch, epoch)
})

test('only the newest rows and a bounded number of the most recent sessions are kept', () => {
  const h = harness()
  for (let index = 0; index < PLUGIN_TURN_LIMIT + 5; index += 1) h.send(index * 10, 'success', 'Stop')
  const result = all(h.ledger)
  assert.deepEqual([result.rows.length, result.oldestSeq, result.latestSeq], [PLUGIN_TURN_LIMIT, 6, PLUGIN_TURN_LIMIT + 5])

  const fill = (h: ReturnType<typeof harness>, count: number, state: AgentState, event?: string) => {
    for (let index = 0; index < count; index += 1) h.send(1, state, event, { sessionId: `fill-${index}` })
  }
  const recent = harness()
  recent.send(0, 'success', 'Stop')
  fill(recent, TURN_SESSION_LIMIT - 1, 'idle')
  recent.send(2, 'success', 'Stop')
  assert.equal(recent.turns().length, 1)
  fill(recent, TURN_SESSION_LIMIT, 'idle')
  recent.send(3, 'success', 'Stop')
  assert.equal(recent.turns().length, 2, 'a forgotten session cannot recognise its duplicate')

  const used = harness()
  used.send(0, 'success', 'Stop')
  fill(used, TURN_SESSION_LIMIT - 1, 'idle')
  used.send(1, 'success', 'Stop')
  used.send(1, 'idle', undefined, { sessionId: 'one-more' })
  used.send(2, 'success', 'Stop')
  assert.equal(used.turns().length, 1, 'a session that was just used is not the one to forget')

  const abandoned = harness()
  fill(abandoned, TURN_SESSION_LIMIT, 'thinking', 'UserPromptSubmit')
  abandoned.send(10, 'success', 'Stop')
  abandoned.send(11, 'success', 'Stop')
  assert.equal(abandoned.turns().length, 1, 'turns that never ended do not push out the session in use')

  const crowded = harness()
  crowded.send(-3_600, 'thinking', 'UserPromptSubmit', { sessionId: 'other' })
  crowded.send(3_600, 'thinking', 'UserPromptSubmit')
  for (let index = 0; index < TURN_SESSION_LIMIT; index += 1) crowded.send(3_601, 'thinking', 'UserPromptSubmit', { sessionId: `fill-${index}` })
  crowded.send(3_602, 'tool-running', 'PreToolUse')
  crowded.send(3_603, 'success', 'Stop')
  assert.deepEqual(crowded.turns().at(-1), ['success', null, 3_603], 'a dropped running turn is not mistaken for a new start')
})

const EVENTS: ReadonlyArray<readonly [AgentState, string]> = [
  ['thinking', 'UserPromptSubmit'], ['tool-running', 'PreToolUse'], ['thinking', 'PostToolUse'], ['thinking', 'session.status'],
  ['waiting-permission', 'PermissionRequest'], ['waiting-input', 'Notification'], ['success', 'Stop'], ['error', 'StopFailure'],
  ['idle', 'session.idle'], ['idle', 'SessionStart'], ['idle', 'PostCompact'], ['thinking', 'PreCompact'], ['offline', 'SessionEnd'],
]
const STRAGGLERS = EVENTS.filter(([, name]) => name !== 'UserPromptSubmit')

for (const seed of [1, 2, 3, 4, 5, 6]) {
  test(`random events keep every ledger invariant (seed ${seed})`, () => {
    const random = seededRandom(seed)
    let now = T0
    const open = () => createTurnLedger({ now: () => now })
    let ledger = open()
    let history: PluginTurn[] = []
    let lastEnd = new Map<string, number>()
    let owed = new Map<string, number>()
    const cursors: Array<{ epoch: string, after: number }> = []

    for (let step = 0; step < 4_000; step += 1) {
      if (random.chance(0.0007)) {
        ledger = open()
        history = []
        lastEnd = new Map()
        owed = new Map()
      }
      const roll = random.int(100)
      now += roll < 70 ? random.int(4_000) : roll < 95 ? random.int(MINUTE) : roll < 98 ? random.int(20 * MINUTE) : -random.int(10 * MINUTE)
      const agent = random.pick([CLAUDE, CODEX, OPENCODE])
      const sessionId = random.pick(['a', 'b'])
      const before = all(ledger).latestSeq
      if (random.chance(0.1)) {
        ledger.end({ ...agent, sessionId }, { reason: random.pick(['completed', 'interrupted']), endedAt: now - random.int(MINUTE) + 5_000 })
      } else {
        const [state, originalEvent] = random.pick(EVENTS)
        const event = { ...agent, sessionId, state, originalEvent, timestamp: now }
        ledger.record(event)
        const prompts = `${agent.source}:${sessionId}`
        if (originalEvent === 'UserPromptSubmit') owed.set(prompts, 1 + (owed.get(prompts) ?? 1))
        if (state === 'success' || state === 'error') {
          const { latestSeq } = all(ledger)
          ledger.record(event)
          assert.equal(all(ledger).latestSeq, latestSeq, `seed ${seed} step ${step}: a repeated result added a row`)
        }
      }

      const { epoch, oldestSeq, latestSeq, rows } = all(ledger)
      const at = `seed ${seed} step ${step}`
      const added = rows.filter(row => row.seq > before)
      assert.equal(added.length, latestSeq - before, at)
      const key = `${agent.source}:${sessionId}`
      const prompted = owed.get(key)
      if (prompted !== undefined) {
        // 第一個提示之前就在跑的回合另外算一列。
        assert.ok(prompted >= added.length, `${at}: more turns than prompts`)
        owed.set(key, prompted - added.length)
      }
      for (const row of added) {
        const previous = lastEnd.get(key) ?? Number.NEGATIVE_INFINITY
        assert.ok(row.endedAt >= previous && (row.startedAt ?? previous) >= previous, `${at}: turns of one session overlap`)
        assert.ok(row.startedAt === null || row.startedAt <= row.endedAt, `${at}: ends before it starts`)
        lastEnd.set(key, row.endedAt)
      }
      history.push(...added)
      history.forEach((row, index) => { if (row.seq !== index + 1) assert.fail(`${at}: seq is not consecutive`) })
      assert.ok(rows.length <= PLUGIN_TURN_LIMIT, at)
      assert.equal(oldestSeq, rows[0]?.seq ?? latestSeq + 1, at)

      if (random.chance(0.05)) cursors.push({ epoch, after: random.chance(0.5) ? latestSeq : random.int(latestSeq + 1) })
      if (cursors.length > 0) {
        const cursor = random.pick(cursors)
        const page = all(ledger, cursor)
        const sameRun = cursor.epoch === page.epoch
        const wanted = sameRun ? history.filter(row => row.seq > cursor.after) : history
        const got = new Set(page.rows.map(row => row.seq))
        const missed = !sameRun || wanted.some(row => !got.has(row.seq))
        assert.equal(cursor.epoch !== page.epoch || cursor.after < page.oldestSeq - 1, missed, `${at}: gap formula`)
        assert.deepEqual(page.rows, wanted.slice(-PLUGIN_TURN_LIMIT), at)
      }
    }
  })

  test(`stragglers in any order inside the grace period never add a turn (seed ${seed})`, () => {
    const random = seededRandom(100 + seed)
    for (let round = 0; round < 400; round += 1) {
      const h = harness()
      const closing = random.pick(['success', 'error', 'offline', 'transcript'] as const)
      h.send(0, 'thinking', 'UserPromptSubmit')
      h.send(1, 'tool-running', 'PreToolUse')
      if (closing === 'transcript') h.end(20, 'interrupted', 2)
      else h.send(20, closing)
      const expected = h.turns()
      const late = Array.from({ length: random.int(8) }, () => random.int(TURN_GRACE_MS + 1)).sort((a, b) => a - b)
      const sent = late.map(offset => {
        const [state, name] = random.pick(STRAGGLERS.filter(([state]) => state !== 'offline'))
        h.send(20 + offset / SECOND, state, name)
        return `${offset}:${name}`
      })
      h.end(26, 'completed', 26)
      assert.deepEqual(h.turns(), expected, `seed ${seed} round ${round}: ${closing} ${sent.join(' ')}`)
    }
  })
}

test('subagent work is never a turn of its own, and keeps the running turn alive', () => {
  const h = harness()
  const subagent = { subagent: true } as const
  h.send(0, 'thinking', 'UserPromptSubmit')
  h.send(2, 'tool-running', 'PreToolUse', subagent)
  h.send(3, 'success', 'Stop', subagent)
  h.send(5, 'success', 'Stop')
  h.send(20, 'tool-running', 'PreToolUse', subagent)
  h.send(21, 'thinking', 'PostToolUse', subagent)
  h.send(60, 'thinking', 'UserPromptSubmit')
  h.send(65, 'tool-running', 'PreToolUse', subagent)
  h.send(80, 'thinking', 'UserPromptSubmit')
  h.send(90, 'success', 'Stop')
  assert.deepEqual(h.turns(), [['success', 0, 5], ['interrupted', 60, 65], ['success', 80, 90]])
})

test('OpenCode: a stopped turn is interrupted, and the idle that follows adds nothing', () => {
  const h = harness(OPENCODE)
  h.send(0, 'thinking', 'session.status')
  h.send(8, 'idle', 'session.aborted')
  h.send(9, 'idle', 'session.idle')
  h.send(30, 'idle', 'session.aborted')
  assert.deepEqual(h.turns().map(([outcome, , end]) => [outcome, end]), [['interrupted', 8]])
})

test('one prompt is one turn, however often the agent stops, resumes or asks for attention', () => {
  const h = harness()
  h.send(0, 'thinking', 'UserPromptSubmit')
  h.send(10, 'success', 'Stop')
  // stop hook 擋下結束，每次停下都會再送一次 Stop。
  h.send(20, 'tool-running', 'PreToolUse')
  h.send(30, 'success', 'Stop')
  h.send(60, 'success', 'Stop')
  h.send(90, 'waiting-permission', 'Notification')
  h.send(100, 'thinking', 'Notification')
  h.send(110, 'error', 'StopFailure')
  assert.deepEqual(h.turns(), [['success', 0, 10]])
  h.send(200, 'thinking', 'UserPromptSubmit')
  h.send(210, 'success', 'Stop')
  assert.deepEqual(h.turns(), [['success', 0, 10], ['success', 200, 210]])
})

test('a killed turn ends when it was last seen working, not when the session was resumed', () => {
  const h = harness()
  h.send(0, 'thinking', 'UserPromptSubmit')
  h.send(5, 'tool-running', 'PreToolUse')
  h.send(65, 'waiting-input', 'Notification')
  h.send(28_800, 'idle', 'SessionStart')
  h.send(28_810, 'thinking', 'UserPromptSubmit')
  h.send(28_820, 'success', 'Stop')
  assert.deepEqual(h.turns(), [['interrupted', 0, 5], ['success', 28_810, 28_820]])
})

test('the idle sent for a transcript end does not end a prompt that arrived in between', () => {
  const h = harness()
  h.send(0, 'thinking', 'UserPromptSubmit')
  h.end(12, 'interrupted', 4)
  h.send(12.001, 'thinking', 'UserPromptSubmit')
  h.send(12.002, 'idle', TURN_END_EVENT)
  h.send(20, 'success', 'Stop')
  assert.deepEqual(h.turns(), [['interrupted', 0, 4], ['success', 12.001, 20]])
})

// 順序取自真的 OpenCode 1.19.6（`opencode serve` 加本機模型）。
test('OpenCode: each prompt is its own turn, stopping interrupts, and one killed with OpenCode ends when it last worked', () => {
  const h = harness(OPENCODE)
  h.send(0, 'thinking', 'chat.message')
  h.send(1.7, 'idle', 'session.status')
  h.send(4, 'thinking', 'chat.message')
  h.send(4.1, 'idle', 'session.status')
  h.send(6.5, 'thinking', 'chat.message')
  h.send(8.4, 'idle', 'session.aborted')
  h.send(10, 'thinking', 'chat.message')
  h.send(16, 'idle', 'session.status')
  h.send(60, 'thinking', 'session.status')
  h.send(61, 'idle', 'session.status')
  assert.deepEqual(h.turns(), [['success', 0, 1.7], ['success', 4, 4.1], ['interrupted', 6.5, 8.4], ['success', 10, 16]], 'compacting by hand is not a prompt')
  h.send(70, 'thinking', 'chat.message')
  h.send(75, 'tool-running', 'tool.execute.before')
  h.send(28_800, 'thinking', 'chat.message')
  h.send(28_810, 'idle', 'session.status')
  assert.deepEqual(h.turns().slice(4), [['interrupted', 70, 75], ['success', 28_800, 28_810]])
})

// 識別碼取自真的 Codex 0.180.0 與 Claude Code 2.1.357：執行中補送的提示沿用同一個 turn_id／prompt_id。
test('a prompt sent into a running turn joins it, and only a new turn id starts another turn', () => {
  for (const agent of [CODEX, CLAUDE]) {
    const h = harness(agent)
    h.send(0, 'thinking', 'UserPromptSubmit', { turnId: 't1' })
    h.send(1, 'tool-running', 'PreToolUse', { turnId: 't1' })
    h.send(3, 'thinking', 'UserPromptSubmit', { turnId: 't1' })
    h.send(6, 'success', 'Stop', { turnId: 't1' })
    h.send(20, 'thinking', 'UserPromptSubmit', { turnId: 't2' })
    h.send(25, 'thinking', 'UserPromptSubmit', { turnId: 't3' })
    h.send(30, 'success', 'Stop', { turnId: 't3' })
    assert.deepEqual(h.turns(), [['success', 0, 6], ['interrupted', 20, 20], ['success', 25, 30]], agent.source)
  }
  const joinedLate = harness(CODEX)
  joinedLate.send(1, 'tool-running', 'PreToolUse', { turnId: 't1' })
  joinedLate.send(3, 'thinking', 'UserPromptSubmit', { turnId: 't1' })
  joinedLate.send(6, 'success', 'Stop', { turnId: 't1' })
  assert.deepEqual(joinedLate.turns(), [['success', null, 6]], 'the app was started in the middle of the turn')
})
