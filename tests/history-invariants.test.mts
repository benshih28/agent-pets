import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { HistoryStore } from '../electron/history.ts'
import { rebuildSessionUsage } from '../electron/history/aggregates.ts'
import { EventQueue, type HistoryQueuedEvent } from '../electron/history/queue.ts'
import type { SqliteStore } from '../electron/storage/sqlite.ts'
import type { AgentState, AgentStatusEvent } from '#shared/types/agent.ts'
import type { HistoryTokenUsageRecord } from '#shared/types/history.ts'
import { tempDirectory } from './support/temp-dir.mts'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 7, 13, 12)
const PROJECTS = ['a'.repeat(32), 'b'.repeat(32), undefined]
const STATES: AgentState[] = ['thinking', 'tool-running', 'tool-running', 'waiting-permission', 'waiting-input', 'idle', 'success', 'error', 'offline']
const SEEDS = [1, 42, 2026]

function open(t: { after(fn: () => void): void }, now: () => number = () => NOW) {
  const directory = tempDirectory(t, 'agent-pets-invariants-')
  const store = new HistoryStore(path.join(directory, 'history.sqlite'), {
    now,
    localDate: timestamp => new Date(timestamp).toISOString().slice(0, 10),
  })
  t.after(() => store.close())
  return { store, database: (store as unknown as { database: SqliteStore }).database }
}

function random(seed: number) {
  let state = seed
  const next = () => { state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0; return state / 2 ** 32 }
  const int = (max: number) => Math.floor(next() * max)
  return { next, int, pick: <T,>(items: readonly T[]): T => items[int(items.length)]! }
}

type Operation =
  | { kind: 'event', event: AgentStatusEvent, petId: string }
  | { kind: 'usage', record: HistoryTokenUsageRecord }
  | { kind: 'batch', records: HistoryTokenUsageRecord[] }

// 產生的序列刻意滿足「重建 = 重播」的前提：見下方固定前提的測試。
function operations(seed: number, count: number): Operation[] {
  const rng = random(seed)
  let clock = NOW - 20 * DAY
  const sessions = Array.from({ length: 120 }, (_, index) => ({
    sessionId: `s-${index}`,
    adapterId: rng.pick(['claude-code', 'codex'] as const),
    projectId: rng.pick(PROJECTS),
    petId: rng.pick(['aang-airbender', 'wolf']),
  }))
  const records: HistoryTokenUsageRecord[] = []
  const usage = (): HistoryTokenUsageRecord => {
    if (records.length > 0 && rng.next() < 0.3) {
      // 部分重讀後的更正：只有數量與專案會變；時間、session、模型與品質不變。
      const index = rng.int(records.length)
      records[index] = { ...records[index]!, input: rng.int(500), output: 1 + rng.int(90), projectId: rng.pick(PROJECTS) }
      return records[index]!
    }
    const session = rng.pick(sessions)
    const record: HistoryTokenUsageRecord = {
      adapterId: session.adapterId,
      agentId: 'agent',
      sessionId: rng.next() < 0.8 ? session.sessionId : undefined,
      sourceEventId: `u-${records.length}`,
      occurredAt: clock,
      input: rng.int(500),
      output: 1 + rng.int(90),
      cacheRead: rng.int(50),
      cacheWrite: rng.int(20),
      quality: 'exact',
      projectId: session.projectId,
      model: rng.pick(['model-a', 'model-b', '']),
    }
    records.push(record)
    return record
  }
  return Array.from({ length: count }, (_, index): Operation => {
    clock += 1 + rng.int(rng.next() < 0.02 ? DAY : 400_000)
    const choice = rng.next()
    if (choice < 0.1) return { kind: 'usage', record: usage() }
    if (choice < 0.16) return { kind: 'batch', records: Array.from({ length: 1 + rng.int(6) }, usage) }
    const session = rng.pick(sessions)
    const state = rng.pick(STATES)
    return {
      kind: 'event',
      petId: session.petId,
      event: {
        adapterId: session.adapterId,
        source: 'codex',
        sessionId: session.sessionId,
        projectId: session.projectId,
        state,
        timestamp: clock,
        ...(rng.next() < 0.2 ? { eventId: `e-${index}` } : {}),
        ...(state === 'tool-running' ? { toolName: rng.pick(['Bash', 'Read']) } : {}),
        ...(rng.next() < 0.1 ? { tokenUsage: { input: rng.int(100), output: rng.int(30), quality: rng.pick(['exact', 'estimated'] as const) } } : {}),
      },
    }
  })
}

function apply(store: HistoryStore, operation: Operation): void {
  if (operation.kind === 'event') store.recordEvent(operation.event, operation.petId, NOW)
  else if (operation.kind === 'usage') store.recordTokenUsage(operation.record, NOW)
  else store.recordTokenUsageBatch(operation.records, NOW)
}

function rows(database: SqliteStore, sql: string): string[] {
  return database.prepare(sql).all().map(row => JSON.stringify(row)).sort()
}

// 更正把用量搬走後留下全 0 的列；重建沒有事件可加，不會產生它們。
function aggregates(database: SqliteStore) {
  const nonZero = 'token_input + token_output + token_cache_read + token_cache_write'
  return {
    daily: rows(database, `SELECT * FROM daily_stats WHERE sessions_completed + sessions_failed + active_ms + ${nonZero} > 0`),
    models: rows(database, `SELECT * FROM daily_model_stats WHERE ${nonZero} > 0`),
    sessionUsage: rows(database, `SELECT * FROM session_model_usage WHERE ${nonZero} > 0`),
  }
}

function rebuild(store: HistoryStore, database: SqliteStore): void {
  store.rebuildDailyStats()
  database.exec('DELETE FROM session_model_usage')
  rebuildSessionUsage(database)
}

function everything(database: SqliteStore): Record<string, string[]> {
  const tables = ['events', 'sessions', 'daily_stats', 'daily_model_stats', 'session_model_usage', 'session_timeline']
  return Object.fromEntries(tables.map(table => [table, rows(database, `SELECT * FROM ${table}`)]))
}

test('rebuilding the aggregates equals replaying random event sequences', t => {
  for (const seed of SEEDS) {
    const { store, database } = open(t)
    store.batch(() => { for (const operation of operations(seed, 900)) apply(store, operation) })
    const incremental = aggregates(database)
    assert.ok(incremental.daily.length > 10 && incremental.models.length > 5 && incremental.sessionUsage.length > 5, `seed ${seed}`)
    assert.ok(incremental.daily.some(row => /"sessions_failed":[1-9]/.test(row)), `seed ${seed} has failures`)
    rebuild(store, database)
    assert.deepEqual(aggregates(database), incremental, `seed ${seed}`)
  }
})

test('writing the same event or usage record again changes no table', t => {
  for (const seed of SEEDS) {
    const { store, database } = open(t)
    for (const operation of operations(seed, 250)) {
      apply(store, operation)
      const before = everything(database)
      // 批次裡同一筆紀錄的舊版本重送等於把它改回去，只重送最後的版本。
      if (operation.kind === 'batch') {
        const latest = new Map(operation.records.map(record => [record.sourceEventId, record]))
        store.recordTokenUsageBatch([...latest.values()], NOW)
      } else apply(store, operation)
      assert.deepEqual(everything(database), before, `seed ${seed}: ${JSON.stringify(operation)}`)
    }
  }
})

test('an event that throws inside a queued batch rolls back only itself', t => {
  const clean = open(t)
  const dirty = open(t)
  dirty.database.exec(`CREATE TEMP TRIGGER reject_bad BEFORE INSERT ON daily_stats WHEN NEW.adapter_id = 'claude-code' BEGIN SELECT RAISE(ABORT, 'rejected'); END`)
  const originalError = console.error
  console.error = () => {}
  t.after(() => { console.error = originalError })
  const event = (sessionId: string, adapterId: AgentStatusEvent['adapterId']): AgentStatusEvent =>
    ({ adapterId, source: 'codex', sessionId, state: 'success', timestamp: NOW - 1000 })
  clean.store.queueEvent(event('one', 'codex'))
  clean.store.queueEvent(event('two', 'codex'))
  dirty.store.queueEvent(event('one', 'codex'))
  dirty.store.queueEvent(event('broken', 'claude-code'))
  dirty.store.queueEvent(event('two', 'codex'))
  assert.equal(clean.store.flushQueued(), 2)
  assert.equal(dirty.store.flushQueued(), 2)
  assert.deepEqual(everything(dirty.database), everything(clean.database))
})

test('a failed commit puts the batch back at the front and backs off up to five seconds', t => {
  const originalError = console.error
  console.error = () => {}
  t.after(() => { console.error = originalError })
  const delays: number[] = []
  let retry: (() => void) | null = null
  let failing = true
  const committed: string[][] = []
  const queue = new EventQueue({
    isOpen: () => true,
    commit: items => {
      if (failing) throw new Error('SQLITE_BUSY')
      committed.push(items.map(item => item.event.sessionId!))
      return { recorded: items.length, callbacks: [] }
    },
    timers: {
      setImmediate: () => ({}) as ReturnType<typeof setImmediate>,
      clearImmediate: () => {},
      setTimeout: (callback, delay) => { delays.push(delay); retry = callback; return {} as ReturnType<typeof setTimeout> },
      clearTimeout: () => { retry = null },
    },
  })
  const item = (sessionId: string): HistoryQueuedEvent =>
    ({ event: { source: 'codex', sessionId, state: 'success', timestamp: NOW }, petId: 'wolf', receivedAt: NOW })
  queue.push(item('a'))
  queue.push(item('b'))
  assert.equal(queue.flush(), 0)
  queue.push(item('c'))
  for (let attempt = 0; attempt < 6; attempt += 1) retry!()
  failing = false
  retry!()
  assert.deepEqual(delays, [250, 500, 1000, 2000, 4000, 5000, 5000])
  assert.deepEqual(committed, [['a', 'b', 'c']])
  queue.flush()
  assert.equal(committed.length, 1, 'nothing is left to commit')
})

const base = (overrides: Partial<AgentStatusEvent>): AgentStatusEvent =>
  ({ adapterId: 'codex', source: 'codex', sessionId: 's', state: 'thinking', timestamp: NOW - 1000, ...overrides })
const completions = (database: SqliteStore) => database
  .prepare('SELECT local_date, pet_id, project_id, sessions_completed, sessions_failed FROM daily_stats WHERE sessions_completed + sessions_failed > 0 ORDER BY 1, 2, 3')
  .all().map(row => Object.values(row))

test('a project known only by name keeps its own completions through a rebuild', t => {
  const { store, database } = open(t)
  store.recordEvent(base({ state: 'success', project: 'demo' }))
  store.recordEvent(base({ state: 'success', project: 'other' }))
  const live = completions(database)
  assert.equal(live.length, 2)
  for (const row of live) assert.match(String(row[2]), /^[a-f0-9]{24}$/)
  store.rebuildDailyStats()
  assert.deepEqual(completions(database), live)
})

// 以下固定「重建 = 重播」不成立的情況；這些是沿用的行為，改動它們要連同這裡一起改。
test('premise: a session that changes pets before failing is rebuilt under its first pet', t => {
  const { store, database } = open(t)
  store.recordEvent(base({}), 'aang-airbender')
  store.recordEvent(base({ state: 'error' }), 'wolf')
  assert.deepEqual(completions(database).map(row => row[1]), ['wolf'])
  store.rebuildDailyStats()
  assert.deepEqual(completions(database).map(row => row[1]), ['aang-airbender'])
})

test('premise: successes must arrive in time order to be rebuilt on the same day', t => {
  const { store, database } = open(t)
  store.recordEvent(base({ state: 'success', eventId: 'late', timestamp: NOW }))
  store.recordEvent(base({ state: 'success', eventId: 'early', timestamp: NOW - DAY }))
  assert.deepEqual(completions(database).map(row => row[0]), ['2026-08-13'])
  store.rebuildDailyStats()
  assert.deepEqual(completions(database).map(row => row[0]), ['2026-08-12'])
})

test('premise: retention keeps aggregates whose events are gone, so a rebuild forgets them', t => {
  let now = NOW
  const { store, database } = open(t, () => now)
  store.recordEvent(base({ state: 'success' }))
  now += 91 * DAY
  store.prune()
  assert.equal(completions(database).length, 1)
  store.rebuildDailyStats()
  assert.equal(completions(database).length, 0)
})

test('premise: a correction never lowers the stored quality or last-seen time of a usage row', t => {
  const { store, database } = open(t)
  const record = (sourceEventId: string, occurredAt: number, quality: 'exact' | 'estimated'): HistoryTokenUsageRecord =>
    ({ adapterId: 'codex', agentId: 'codex', sessionId: 's', sourceEventId, occurredAt, input: 10, quality })
  store.recordTokenUsage(record('a', NOW - 2000, 'estimated'))
  store.recordTokenUsage(record('b', NOW - 1000, 'exact'))
  store.recordTokenUsage(record('b', NOW - 3000, 'estimated'))
  const read = () => [
    database.prepare('SELECT token_quality FROM daily_stats').get()!.token_quality,
    database.prepare('SELECT last_at FROM session_model_usage').get()!.last_at,
  ]
  assert.deepEqual(read(), ['exact', NOW - 1000])
  rebuild(store, database)
  assert.deepEqual(read(), ['estimated', NOW - 2000])
})

test('premise: idempotency needs a timestamp that is not ahead of the receive time', t => {
  const { store, database } = open(t)
  const future = base({ state: 'success', timestamp: NOW + 60_000 })
  assert.equal(store.recordEvent(future, 'wolf', NOW), true)
  assert.equal(store.recordEvent(future, 'wolf', NOW), false)
  assert.equal(store.recordEvent(future, 'wolf', NOW + 1000), true)
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM events').get()!.n, 2)
})

test('premise: a batch correction with unchanged totals keeps the older last-seen time', t => {
  const { store, database } = open(t)
  const record = { adapterId: 'codex', agentId: 'codex', sessionId: 's', sourceEventId: 'a', occurredAt: NOW - 2000, input: 10, quality: 'exact' } as const
  store.recordTokenUsageBatch([record])
  store.recordTokenUsageBatch([{ ...record, occurredAt: NOW - 1000 }])
  const lastAt = () => database.prepare('SELECT last_at FROM session_model_usage').get()!.last_at
  assert.equal(lastAt(), NOW - 2000)
  rebuild(store, database)
  assert.equal(lastAt(), NOW - 1000)
})
