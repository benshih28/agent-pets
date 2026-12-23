import assert from 'node:assert/strict'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import type { PluginDataTopic } from '#shared/types/plugin-data.ts'
import type { QuotaProvider } from '#shared/types/quota.ts'
import { createPluginDataSignals, PLUGIN_DATA_SIGNAL_INTERVAL_MS } from '../electron/plugin-data/signals.ts'
import { PLUGIN_QUOTA_MAX_AGE_MS, readPluginQuota } from '../electron/plugin-data/quota.ts'
import { createQuotaReadings } from '../electron/quota/readings.ts'
import { createQuotaService } from '../electron/quota/service.ts'
import { HistoryStore } from '../electron/history.ts'
import { seededRandom } from './support/seeded.mts'
import { tempDirectory } from './support/temp-dir.mts'

const window = (label: string, patch = {}) => ({ label, usedPercent: 40, remainingPercent: 60, ...patch })

function quota(respond: () => QuotaProvider) {
  let at = 1_700_000_000_000
  let fetches = 0
  const recorded: string[] = []
  const events: string[] = []
  const service = createQuotaService({ now: () => at, sources: [{ fetch: async () => { fetches += 1; return respond() } }] })
  const readings = createQuotaReadings({
    fetch: service.getUsage,
    record: usage => { recorded.push(usage.updatedAt); return true },
    onRecorded: () => {},
    broadcast: () => { events.push('broadcast') },
    onFresh: () => { events.push('fresh') },
    logError: message => { events.push(message) },
  })
  return {
    events, recorded, readings,
    fetches: () => fetches,
    advance: (ms: number) => { at += ms },
    read: () => readPluginQuota({ latest: service.latest, read: readings.read, now: () => at }),
  }
}

test('plugins get neither the plan, the error text, internal window names nor fields added later', async () => {
  const provider = {
    id: 'claude', plan: 'SECRET-PLAN', error: 'SECRET-ERROR', errorKind: 'unauthorized', future: 'SECRET-FUTURE',
    windows: [window('Session', { resetsAt: '2026-01-01T00:00:00.000Z', windowMinutes: 300, note: 'SECRET-NOTE' }), window('SECRET-CODENAME'), window('Weekly', { overage: true }), window('Session')],
  } as unknown as QuotaProvider
  const result = await quota(() => provider).read()
  assert.doesNotMatch(JSON.stringify(result), /SECRET/)
  assert.deepEqual(result.providers, [{
    agent: 'claude', errorKind: 'unauthorized',
    windows: [
      { id: 'session', usedPercent: 40, remainingPercent: 60, resetsAt: '2026-01-01T00:00:00.000Z', windowMinutes: 300 },
      { id: 'other-1', usedPercent: 40, remainingPercent: 60 },
      { id: 'weekly', usedPercent: 40, remainingPercent: 60, overage: true },
      { id: 'other-2', usedPercent: 40, remainingPercent: 60 },
    ],
  }])
})

test('however often plugins ask, fetches stay within elapsed time over the interval plus one', async () => {
  const random = seededRandom(7)
  for (const failing of [false, true]) {
    const h = quota(() => ({ id: 'claude', name: 'Claude', windows: [window('Session')], ...(failing ? { error: 'x', errorKind: 'timeout' } : {}) } as QuotaProvider))
    let elapsed = 0
    for (let step = 0; step < 2_000; step += 1) {
      await Promise.all([h.read(), h.read(), h.read()])
      assert.ok(h.fetches() <= Math.floor(elapsed / PLUGIN_QUOTA_MAX_AGE_MS) + 1, `${h.fetches()} fetches in ${elapsed} ms`)
      const wait = random.int(60_000)
      elapsed += wait
      h.advance(wait)
    }
    assert.ok(h.fetches() > 50)
  }
})

test('a fetch caused by a plugin is recorded and shown like any other, and only a fresh one is announced', async () => {
  const h = quota(() => ({ id: 'claude', name: 'Claude', windows: [] } as QuotaProvider))
  await h.read()
  assert.deepEqual([h.recorded.length, h.events], [1, ['broadcast', 'fresh']])
  await h.read()
  await h.readings.read()
  assert.deepEqual([new Set(h.recorded).size, h.events], [1, ['broadcast', 'fresh']])
})

test('clearing the history does not lose the current quota: the next cached reading puts it back', async t => {
  const store = new HistoryStore(path.join(tempDirectory(t, 'quota-history-'), 'history.sqlite'), { now: () => 1_700_000_000_000 })
  t.after(() => store.close())
  const service = createQuotaService({ now: () => 1_700_000_000_000, sources: [{ fetch: async () => ({ id: 'claude', name: 'Claude', windows: [{ id: 'session', ...window('Session') }] } as QuotaProvider) }] })
  const readings = createQuotaReadings({ fetch: service.getUsage, record: usage => store.recordQuotaSnapshot(usage), onRecorded: () => {}, broadcast: () => {}, onFresh: () => {}, logError: assert.fail })
  await readings.read()
  store.clear()
  assert.equal(store.getSummary().quota, null)
  await readings.read()
  assert.equal(store.getSummary().quota?.providers.length, 1)
})

test('after the clock is set back, the quota written last is the current one and is written once', t => {
  let now = 1_700_000_000_000
  const store = new HistoryStore(path.join(tempDirectory(t, 'quota-history-'), 'history.sqlite'), { now: () => now })
  t.after(() => store.close())
  const record = (remainingPercent: number) => store.recordQuotaSnapshot({
    updatedAt: new Date(now).toISOString(), providers: [{ id: 'claude', name: 'Claude', windows: [{ id: 'session', label: 'Session', remainingPercent }] }],
  })
  assert.equal(record(80), true)
  now -= 8 * 3_600_000
  assert.deepEqual([record(40), record(40)], [true, false])
  assert.equal(store.getSummary().quota?.providers[0]?.windows[0]?.remainingPercent, 40)
})

test('a clock set back expires the cached quota instead of keeping it until the clock catches up', async () => {
  let now = 1_700_000_000_000
  let fetches = 0
  const service = createQuotaService({ now: () => now, sources: [{ fetch: async () => { fetches += 1; return { id: 'claude', name: 'Claude', windows: [] } as unknown as QuotaProvider } }] })
  await service.getUsage()
  now -= 8 * 3_600_000
  assert.equal((await service.getUsage(true)).throttled, undefined)
  assert.equal(fetches, 2)
  now -= 1_000
  await service.getUsage()
  assert.equal(fetches, 3)
})

test('a history failure is logged and does not lose the reading', async () => {
  const events: string[] = []
  const usage = { updatedAt: 'now', providers: [] }
  const readings = createQuotaReadings({
    fetch: async () => usage, record: () => { throw new Error('locked') }, onRecorded: assert.fail,
    broadcast: () => { events.push('broadcast') }, onFresh: () => { events.push('fresh') }, logError: message => { events.push(message) },
  })
  assert.equal(await readings.read(), usage)
  assert.deepEqual(events, ['History quota snapshot failed', 'broadcast', 'fresh'])
})

function signals(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const sent: Array<[PluginDataTopic, number]> = []
  const instance = createPluginDataSignals(topic => { sent.push([topic, Date.now()]) })
  t.after(() => instance.dispose())
  return { ...instance, sent }
}

test('every change is followed by a signal within the interval, and a steady stream cannot starve or flood it', t => {
  const h = signals(t)
  const interval = PLUGIN_DATA_SIGNAL_INTERVAL_MS.usage
  let last = 0
  for (let at = 0; at < 60_000; at += 100) {
    h.changed('usage')
    last = Date.now()
    t.mock.timers.tick(100)
  }
  t.mock.timers.tick(interval)
  const times = h.sent.map(([, at]) => at)
  assert.ok(times.length >= 60_000 / interval && times.length <= 60_000 / interval + 1, String(times.length))
  assert.ok(times.at(-1)! >= last)
  assert.ok(times.every((at, index) => index === 0 || at - times[index - 1]! >= interval))
})

test('topics do not delay each other and nothing is sent after disposal', t => {
  const h = signals(t)
  h.changed('usage')
  h.changed('turns')
  t.mock.timers.tick(PLUGIN_DATA_SIGNAL_INTERVAL_MS.turns)
  assert.deepEqual(h.sent.map(([topic]) => topic), ['turns'])
  h.dispose()
  t.mock.timers.tick(60_000)
  assert.equal(h.sent.length, 1)
})
