import assert from 'node:assert/strict'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { HistoryStore, type HistoryStoreOptions } from '../electron/history.ts'
import { LOCAL_USAGE_FORMATS } from '../electron/local-usage/formats.ts'
import { publicModel } from '../electron/plugin-data/public-model.ts'
import { createPluginUsageReader, type PluginUsageReader } from '../electron/plugin-data/usage.ts'
import { AGENT_FAMILY_REGISTRY, FAMILY_ADAPTER_IDS } from '#shared/types/agent.ts'
import type { HistoryTokenUsageRecord } from '#shared/types/history.ts'
import { PLUGIN_USAGE_MAX_DAYS, PLUGIN_USAGE_MAX_HOURS, type PluginUsageResult } from '#shared/types/plugin-data.ts'
import { localDateKey } from '#shared/utils/local-date.ts'
import { queryDatabase, seededRandom } from './support/seeded.mts'
import { tempDirectory } from './support/temp-dir.mts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const
type Totals = Record<typeof FIELDS[number], number>

function setup(t: TestContext, options: HistoryStoreOptions = {}) {
  const database = path.join(tempDirectory(t, 'agent-pets-plugin-usage-'), 'history.sqlite')
  const clock = { now: Date.UTC(2026, 10, 5, 12, 0, 0) }
  const store = new HistoryStore(database, { now: () => clock.now, retentionDays: 400, ...options })
  t.after(() => store.close())
  const reader = createPluginUsageReader({ history: () => store, now: () => clock.now })
  return { database, clock, store, reader }
}

function record(overrides: Partial<HistoryTokenUsageRecord> & { sourceEventId: string, occurredAt: number }): HistoryTokenUsageRecord {
  return {
    adapterId: 'claude-code', agentId: 'claude', sessionId: 's', model: 'claude-opus-4-5',
    input: 1, output: 2, cacheRead: 3, cacheWrite: 4, quality: 'exact', ...overrides,
  }
}

function ok(reader: PluginUsageReader, input: unknown): PluginUsageResult {
  const result = reader.query(input)
  assert.ok(!('ok' in result), JSON.stringify(result))
  return result
}

function sum(rows: readonly Totals[]): Totals {
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const row of rows) for (const field of FIELDS) total[field] += row[field]
  return total
}

function sqlSum(database: string, sql: string, ...params: unknown[]): Totals {
  return queryDatabase(database, prepare => {
    const [row] = prepare(`
      SELECT COALESCE(SUM(token_input), 0) AS input, COALESCE(SUM(token_output), 0) AS output,
             COALESCE(SUM(token_cache_read), 0) AS cacheRead, COALESCE(SUM(token_cache_write), 0) AS cacheWrite
      FROM ${sql}`).all(...params)
    return { input: Number(row!.input), output: Number(row!.output), cacheRead: Number(row!.cacheRead), cacheWrite: Number(row!.cacheWrite) }
  })
}

const MODELS = ['claude-opus-4-5', 'claude-sonnet-4-5', 'gpt-5-codex', 'acme-gpt-5', 'ft:gpt-4o:acme', ''] as const

/** 隨機匯入含更正（同一 sourceEventId 改值、改時間、改型號）；回傳每個鍵最後應有的樣子。 */
function importRandom(store: HistoryStore, seed: number, from: number, to: number, count: number) {
  const random = seededRandom(seed)
  const latest = new Map<string, HistoryTokenUsageRecord>()
  let batch: HistoryTokenUsageRecord[] = []
  for (let index = 0; index < count; index += 1) {
    const codex = random.chance(0.5)
    const id = `record-${random.int(Math.ceil(count * 0.7))}`
    const adapterId = codex ? 'codex' : 'claude-code'
    const key = `${adapterId}/${id}`
    const next = record({
      adapterId,
      agentId: codex ? 'codex' : 'claude',
      sourceEventId: id,
      projectId: random.chance(0.5) ? 'a'.repeat(64) : undefined,
      model: random.pick(MODELS),
      occurredAt: from + random.int(to - from) + (random.chance(0.2) ? 0.5 : 0),
      input: random.int(1000),
      output: random.int(1000),
      cacheRead: random.int(1000),
      cacheWrite: 1 + random.int(1000),
    })
    latest.set(key, { ...next, model: next.model || latest.get(key)?.model || '' })
    batch.push(next)
    if (random.chance(0.15)) {
      store.recordTokenUsageBatch(batch)
      batch = []
    }
  }
  store.recordTokenUsageBatch(batch)
  return [...latest.values()]
}

const expected = (records: readonly HistoryTokenUsageRecord[], include: (value: HistoryTokenUsageRecord) => boolean): Totals =>
  sum(records.filter(include).map(value => ({
    input: value.input!, output: value.output!, cacheRead: value.cacheRead!, cacheWrite: value.cacheWrite!,
  })))

test('day and hour rows conserve the stored totals, including corrections and any whole-hour split', t => {
  for (let seed = 1; seed <= 12; seed += 1) {
    const { database, store, reader, clock } = setup(t)
    const start = clock.now - 5 * DAY
    const records = importRandom(store, seed, start, clock.now - DAY, 300)
    const random = seededRandom(seed + 1000)
    for (let round = 0; round < 8; round += 1) {
      const from = start - 2 * HOUR + random.int(3 * DAY)
      const to = from + 1 + random.int(PLUGIN_USAGE_MAX_HOURS * HOUR)
      const [firstHour, endHour] = [Math.floor(from / HOUR) * HOUR, Math.ceil(to / HOUR) * HOUR]
      const at = firstHour + random.int(Math.ceil((endHour - firstHour) / HOUR)) * HOUR
      const hourRows = ok(reader, { grain: 'hour', from, to }).rows
      const whole = sum(hourRows)
      const context = `seed ${seed} round ${round} [${from}, ${at}, ${to})`
      for (const row of hourRows) assert.ok('startAt' in row && row.startAt >= firstHour && row.startAt < to, context)
      assert.deepEqual(whole, sqlSum(database, "events WHERE type = 'agent.token_usage' AND occurred_at >= ? AND occurred_at < ?", firstHour, endHour), context)
      assert.deepEqual(whole, expected(records, value => value.occurredAt >= firstHour && value.occurredAt < endHour), context)
      assert.equal(ok(reader, { grain: 'hour', from: firstHour, to: endHour }).rows, hourRows, 'same hours, same cached rows')
      if (at > from) {
        assert.deepEqual(sum([
          ...ok(reader, { grain: 'hour', from, to: at }).rows,
          ...ok(reader, { grain: 'hour', from: at, to }).rows,
        ]), whole, context)
      }

      const first = localDateKey(from)
      const last = localDateKey(from + random.int(3 * DAY))
      const days = sum(ok(reader, { grain: 'day', from: first, to: last }).rows)
      assert.deepEqual(days, sqlSum(database, 'daily_model_stats WHERE local_date BETWEEN ? AND ?', first, last), context)
      assert.deepEqual(days, expected(records, value => {
        const date = localDateKey(value.occurredAt)
        return date >= first && date <= last
      }), context)
    }
    store.close()
  }
})

test('rows are unique per time, family and public model and come in that order', t => {
  const { store, reader, clock } = setup(t)
  importRandom(store, 7, clock.now - DAY, clock.now, 400)
  const families = Object.keys(AGENT_FAMILY_REGISTRY)
  for (const rows of [
    ok(reader, { grain: 'day', from: localDateKey(clock.now - DAY), to: localDateKey(clock.now) }).rows,
    ok(reader, { grain: 'hour', from: clock.now - DAY, to: clock.now }).rows,
  ]) {
    const order = rows.map(row => [
      'date' in row ? Date.parse(row.date) : row.startAt, families.indexOf(row.agent), row.model,
    ] as const)
    const sorted = [...order].sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0))
    assert.deepEqual(order, sorted)
    assert.equal(new Set(order.map(key => key.join())).size, order.length)
    assert.ok(rows.some(row => row.model === 'other'))
    assert.ok(rows.every(row => !row.model.includes('acme')))
    for (const row of rows) if ('startAt' in row) assert.equal(row.startAt % HOUR, 0)
  }
})

test('with whole-hour offsets the hours of a local day add up to that day, DST days included', t => {
  const previous = process.env.TZ
  t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous })
  const cases = [
    { zone: 'UTC', date: [2026, 2, 8], hours: 24 },
    { zone: 'Asia/Taipei', date: [2026, 2, 8], hours: 24 },
    { zone: 'America/New_York', date: [2026, 2, 8], hours: 23 },
    { zone: 'America/New_York', date: [2026, 10, 1], hours: 25 },
    { zone: 'Europe/Berlin', date: [2026, 2, 29], hours: 23 },
  ] as const
  for (const [seed, { zone, date: [year, month, day], hours }] of cases.entries()) {
    process.env.TZ = zone
    const { store, reader } = setup(t)
    const start = new Date(year, month, day).getTime()
    const end = new Date(year, month, day + 1).getTime()
    assert.equal((end - start) / HOUR, hours, zone)
    importRandom(store, seed + 1, start - DAY, end + DAY, 500)
    for (const edge of [start - 1, start, end - 1, end]) {
      store.recordTokenUsage(record({ sourceEventId: `edge-${edge}`, occurredAt: edge }))
    }
    const key = localDateKey(start)
    const dayRows = ok(reader, { grain: 'day', from: key, to: key }).rows
    const hourRows = ok(reader, { grain: 'hour', from: start, to: end }).rows
    const fold = (rows: PluginUsageResult['rows']) => {
      const totals = new Map<string, Totals>()
      for (const row of rows) {
        const id = `${row.agent}/${row.model}`
        totals.set(id, sum([totals.get(id) ?? sum([]), row]))
      }
      return [...totals].sort(([a], [b]) => a.localeCompare(b))
    }
    assert.ok(dayRows.length > 0, zone)
    assert.deepEqual(fold(hourRows), fold(dayRows), `${zone} ${key} seed ${seed + 1}`)
    store.close()
  }
})

test('only the two exact query shapes with real dates and bounded spans are accepted', t => {
  const { reader } = setup(t)
  const day = (from: unknown, to: unknown) => ({ grain: 'day', from, to })
  const hour = (from: unknown, to: unknown) => ({ grain: 'hour', from, to })
  const invalid: unknown[] = [
    null, 1, 'day', [], new (class { grain = 'day'; from = '2026-01-01'; to = '2026-01-01' })(),
    {}, { grain: 'week', from: '2026-01-01', to: '2026-01-02' }, { ...day('2026-01-01', '2026-01-02'), extra: 1 },
    day('2026-02-30', '2026-03-01'), day('2026-01-01', '2026-13-01'), day('2026-1-1', '2026-01-02'),
    day('2026-01-02', '2026-01-01'), day(1, 2), day('2025-01-01', '2026-01-02'), day('2026-01-01', undefined),
    hour('0', HOUR), hour(0.5, HOUR), hour(HOUR, HOUR), hour(HOUR, 0), hour(0, PLUGIN_USAGE_MAX_HOURS * HOUR + 1),
    hour(0, Number.NaN), hour(0, Number.MAX_SAFE_INTEGER + 1),
  ]
  for (const input of invalid) {
    assert.deepEqual(reader.query(input), { ok: false, error: 'invalid_request' }, JSON.stringify(input))
  }
  assert.equal(PLUGIN_USAGE_MAX_DAYS, 366)
  // 2024 是閏年：整年 366 天剛好在上限內。
  ok(reader, day('2024-01-01', '2024-12-31'))
  assert.deepEqual(reader.query(day('2024-01-01', '2025-01-01')), { ok: false, error: 'invalid_request' })
  ok(reader, day('2024-02-29', '2024-02-29'))
  ok(reader, hour(0, PLUGIN_USAGE_MAX_HOURS * HOUR))
})

test('a missing, closed or unmappable history is host_unavailable, never an empty result', t => {
  const { store, reader } = setup(t)
  const query = { grain: 'day', from: '2026-11-01', to: '2026-11-05' }
  const failure = { ok: false, error: 'host_unavailable' }
  assert.deepEqual(createPluginUsageReader({ history: () => null }).query(query), failure)
  store.recordTokenUsage(record({ sourceEventId: 'x', adapterId: 'mystery', occurredAt: Date.UTC(2026, 10, 3) }))
  assert.deepEqual(reader.query(query), failure)
  store.close()
  assert.deepEqual(reader.query(query), failure)
  for (const format of Object.values(LOCAL_USAGE_FORMATS)) assert.ok((FAMILY_ADAPTER_IDS as readonly string[]).includes(format.provider))
})

test('hourSince is the first whole hour after both the retention boundary and the last clear', t => {
  const { store, reader, clock } = setup(t, { retentionDays: 2 })
  const query = { grain: 'day', from: '2026-11-01', to: '2026-11-05' }
  clock.now += 90_000
  assert.equal(ok(reader, query).hourSince, Math.floor((clock.now - 2 * DAY) / HOUR) * HOUR + HOUR)
  store.clear()
  assert.equal(ok(reader, query).hourSince, Math.floor(clock.now / HOUR) * HOUR + HOUR)
  // 清除剛好落在整點：同一毫秒的紀錄不會匯入，所以那一小時不完整。
  clock.now = Math.ceil(clock.now / HOUR) * HOUR
  store.clear()
  assert.equal(ok(reader, query).hourSince, clock.now + HOUR)
  clock.now += 3 * DAY
  assert.equal(ok(reader, query).hourSince, Math.floor((clock.now - 2 * DAY) / HOUR) * HOUR + HOUR)
  assert.equal(ok(reader, query).today, localDateKey(clock.now))
  assert.equal(ok(reader, query).timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone)
})

test('rows stay cached until the usage data changes, and only then is the listener told', t => {
  let changes = 0
  let seenByListener: number | null = null
  const fixture = setup(t, {
    retentionDays: 2,
    onUsageChanged: () => {
      changes += 1
      // 另一條連線只看得到已提交的資料。
      seenByListener = sqlSum(fixture.database, 'daily_model_stats').input
    },
  })
  const { store, reader, clock } = fixture
  const query = { grain: 'day', from: '2026-10-01', to: '2026-11-30' }
  let previous = ok(reader, query).rows
  const step = (name: string, changed: boolean, work: () => void) => {
    const before = changes
    work()
    const rows = ok(reader, query).rows
    assert.equal(changes > before, changed, `${name}: listener`)
    assert.equal(rows !== previous, changed, `${name}: cache`)
    previous = rows
  }
  const at = (offset: number, id: string) => record({ sourceEventId: id, occurredAt: clock.now - offset })

  assert.equal(changes, 0)
  step('import', true, () => { store.recordTokenUsageBatch([at(1000, 'a')]) })
  step('same record again', false, () => { store.recordTokenUsageBatch([at(1000, 'a')]) })
  step('correction', true, () => { store.recordTokenUsage({ ...at(1000, 'a'), input: 9 }) })
  step('agent event', false, () => {
    store.recordEvent({ source: 'claude', adapterId: 'claude-code', sessionId: 'live', state: 'thinking', timestamp: clock.now })
    store.queueEvent({ source: 'claude', adapterId: 'claude-code', sessionId: 'live', state: 'success', timestamp: clock.now })
    store.flushQueued()
  })
  step('quota snapshot', false, () => {
    store.recordQuotaSnapshot({ updatedAt: new Date(clock.now).toISOString(), providers: [] })
  })
  step('prune with nothing expired', false, () => { store.prune(); store.pruneBatch() })
  clock.now += 3 * DAY
  step('prune of expired usage', true, () => { store.prune() })
  step('nothing left to prune', false, () => { store.prune(); store.pruneBatch() })
  step('import', true, () => { store.recordTokenUsage(at(1000, 'b')) })
  clock.now += 3 * DAY
  step('batched prune', true, () => { store.pruneBatch() })
  step('old agent event', false, () => {
    store.recordEvent({ source: 'claude', adapterId: 'claude-code', sessionId: 'old', state: 'success', timestamp: clock.now - 3 * DAY })
  })
  step('batched prune of agent events only', false, () => { assert.ok(store.pruneBatch().events > 0) })
  step('rebuild', true, () => { store.rebuildDailyStats() })
  step('clear', true, () => { store.clear() })

  const committed = changes
  store.batch(() => {
    store.recordTokenUsage(at(1000, 'c'))
    store.batch(() => store.recordTokenUsage(at(500, 'd')))
    assert.equal(changes, committed)
  })
  assert.equal(changes, committed + 1)
  assert.equal(seenByListener, 2)
  assert.throws(() => store.batch(() => {
    store.recordTokenUsage(at(1000, 'e'))
    throw new Error('rollback')
  }))
  store.batch(() => undefined)
  assert.equal(changes, committed + 1)
})

test('a replaced database is never answered from the previous cache, and a failing listener does not fail the import', t => {
  const first = setup(t, { onUsageChanged: () => { throw new Error('listener') } })
  const second = setup(t)
  let current = first.store
  const reader = createPluginUsageReader({ history: () => current })
  const query = { grain: 'day', from: '2026-11-01', to: '2026-11-05' }
  t.mock.method(console, 'error', () => undefined)
  assert.equal(first.store.recordTokenUsage(record({ sourceEventId: 'a', occurredAt: first.clock.now })), true)
  second.store.recordTokenUsage(record({ sourceEventId: 'a', occurredAt: second.clock.now, input: 50 }))
  assert.equal(sum(ok(reader, query).rows).input, 1)
  current = second.store
  assert.equal(first.store.usageVersion, second.store.usageVersion)
  assert.equal(sum(ok(reader, query).rows).input, 50)
})

test('only names made entirely of public vocabulary pass', () => {
  for (const name of [
    'claude-opus-4-1-20250805', 'gpt-5.1-codex-max', 'o4-mini', 'claude-sonnet-4-5', 'claude-3-5-haiku-latest',
    'claude-opus-4-5', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5', 'gpt-5', 'gpt-5-codex', 'gpt-5.1',
    'gpt-5.1-codex', 'gemini-2.5-pro', 'opus', 'sonnet', 'gpt-4o-2024-08-06', 'gpt-4o-mini', 'chatgpt-4o-latest', 'gpt-5.3-codex-spark', 'gpt-5.6-sol', 'gpt-6-terra', 'gpt-6.1-luna', 'claude-opus-5-fast', 'gpt-oss-120b', 'o4-mini-deep-research',
  ]) assert.equal(publicModel(name), name)
  for (const name of [
    'claude-opus-4-8005551234', 'acme-gpt-5', 'ft:gpt-4o:acme', 'gpt-5-alice', 'openai/gpt-5', 'claude@acme',
    'gpt 5', 'gpt-5-', '-gpt', 'gpt--5', 'GPT-5', 'gpt-123', 'gpt-1.2.3', 'gpt-20250230', 'gpt-2025-13-01',
    'gpt-20250101-20250102', 'gpt-12-34-56-78', '09.12-34.56-78.90',
    'max', 'luna', 'sol-5', 'pro-12', 'max-2026-12-25', 'research-lite-3', 'claude-09.12-34.56-78.90-20250101', 'gpt-12-34-5', 'claude-19870412', '4-5', '20250101', `gpt${'-mini'.repeat(20)}`,
  ]) assert.equal(publicModel(name), 'other', name)
  assert.equal(publicModel(''), 'unknown')
})

test('any name with one foreign segment is hidden', () => {
  const words = ['claude', 'gpt', 'opus', 'codex', 'mini', '4', '5.1', 'latest']
  const foreign = ['acme', 'alice', '123', '8005551234', 'x1', 'corp.internal', 'a@b', 'c:d', 'e/f']
  const seed = 20
  const random = seededRandom(seed)
  for (let round = 0; round < 2000; round += 1) {
    const segments = Array.from({ length: 1 + random.int(4) }, () => random.pick(words))
    segments.splice(random.int(segments.length + 1), 0, random.pick(foreign))
    const name = segments.join('-')
    assert.equal(publicModel(name), 'other', `seed ${seed}: ${name}`)
  }
})

test('usage pruned while the clock was ahead is not counted twice when the logs are read again', t => {
  const clock = { now: 1_766_448_000_000 }
  const { store } = setup(t, { now: () => clock.now, retentionDays: 30 })
  const day = localDateKey(clock.now - DAY)
  const at = clock.now - DAY
  // 掃描器只送晚於界線的紀錄。
  const scan = () => { if (at > store.localUsageSince(clock.now)) store.recordTokenUsage(record({ sourceEventId: 'a', occurredAt: at, input: 100 })) }
  const total = () => store.usageDayRows(day, day).reduce((sum, row) => sum + row.input, 0)
  for (const prune of [() => store.prune(), () => store.pruneBatch()]) {
    store.clear()
    clock.now -= 2 * DAY
    store.clear()
    clock.now += 2 * DAY
    scan()
    assert.equal(total(), 100)
    clock.now += 60 * DAY
    prune()
    clock.now -= 60 * DAY
    scan()
    assert.equal(total(), 100)
    assert.ok(store.usageHourSince() > at, 'the pruned hours are reported as incomplete')
  }
})
