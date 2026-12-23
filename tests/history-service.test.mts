import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import {
  createHistoryService,
  HISTORY_PRUNE_INTERVAL_MS,
  HISTORY_STORE_RETRY_DELAYS_MS,
  LOCAL_USAGE_MIN_SCAN_INTERVAL_MS,
  STARTUP_DEFERRED_WORK_MS,
} from '../electron/main/history-service.ts'
import type { HistoryStore } from '../electron/history.ts'
import type { LocalUsageReader, LocalUsageReaderOptions } from '../electron/local-usage.ts'
import { LOCAL_USAGE_CATCH_UP_DELAY_MS, LOCAL_USAGE_TICK_MS } from '../electron/main/scan-schedule.ts'
import { fakeService } from './support/fake-service.mts'

interface ScanResult { recordsImported: number; bytesRead: number; pending: boolean }

function setup(t: TestContext, options: { failOpens?: number; scan?: () => ScanResult } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const calls: string[] = []
  let failOpens = options.failOpens ?? 0
  let scans = 0
  const store = fakeService<HistoryStore>({
    quickCheck: () => true,
    close: () => calls.push('store.close'),
    getRetentionDays: () => 30,
    pruneInBatches: async () => { calls.push('prune') },
  })
  let quitting = false
  let ticks = 0
  let readerOptions: LocalUsageReaderOptions | null = null
  const service = createHistoryService({
    isQuitting: () => quitting,
    projectRouting: () => null,
    pruneProgression: () => { calls.push('xp-prune') },
    databasePath: () => 'history.sqlite',
    openStore: path => {
      calls.push(`open:${path}`)
      if (failOpens > 0) {
        failOpens -= 1
        throw new Error('locked')
      }
      return store
    },
    createLocalUsageReader: readerOpts => {
      readerOptions = readerOpts
      return fakeService<LocalUsageReader>({
        scan: async () => {
          scans += 1
          return options.scan?.() ?? { recordsImported: 0, bytesRead: 10, pending: false }
        },
      })
    },
    homeDir: () => 'home',
    configDirs: () => ({ claude: 'c', codex: 'x' }),
    // 每個掃描 tick 都會問一次電源狀態。
    isOnBatteryPower: () => { ticks += 1; return false },
    onRecovered: () => calls.push('recovered'),
    onHistoryUpdated: () => calls.push('historyUpdated'),
    onLocalRecordsImported: (_records, retentionDays) => calls.push(`imported:${retentionDays}`),
    onLocalScanFinished: () => calls.push('scanFinished'),
    onDeferredStartupWork: () => calls.push('deferred'),
    logError: message => calls.push(`error:${message}`),
  })
  t.after(() => service.dispose())
  return { service, ticks: () => ticks, quit: () => { quitting = true }, calls, scans: () => scans, readerOptions: () => readerOptions }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve()
}

test('start opens the store once and wires the local usage reader', t => {
  const { service, calls, readerOptions } = setup(t)
  service.start()
  service.start()
  assert.equal(calls.filter(call => call.startsWith('open:')).length, 1)
  assert.ok(service.store())
  const options = readerOptions()
  assert.equal(options?.homeDir, 'home')
  assert.equal(options?.history, service.store())
  ;options?.onRecordsImported?.([])
  assert.ok(calls.includes('imported:30'))
})

test('deferred startup work runs after the pet has been on screen', async t => {
  const { service, calls, scans } = setup(t)
  service.start()
  t.mock.timers.tick(STARTUP_DEFERRED_WORK_MS - 1)
  assert.ok(!calls.includes('deferred'))
  t.mock.timers.tick(1)
  assert.ok(calls.includes('deferred'))
  await settle()
  assert.equal(scans(), 1)
  assert.ok(calls.includes('scanFinished'))
})

test('a failed open retries with backoff and stops after the last delay', t => {
  const { service, calls } = setup(t, { failOpens: 10 })
  service.start()
  assert.equal(service.store(), null)
  assert.ok(calls.includes('error:History storage is unavailable'))
  const opens = () => calls.filter(call => call.startsWith('open:')).length
  let previous = opens()
  for (const delay of HISTORY_STORE_RETRY_DELAYS_MS) {
    t.mock.timers.tick(delay - 1)
    assert.equal(opens(), previous)
    t.mock.timers.tick(1)
    assert.ok(opens() > previous)
    previous = opens()
  }
  t.mock.timers.tick(HISTORY_STORE_RETRY_DELAYS_MS.at(-1)! * 2)
  assert.equal(opens(), previous)
})

test('no retry is scheduled while quitting', t => {
  const { service, quit, calls } = setup(t, { failOpens: 10 })
  quit()
  service.start()
  const opens = calls.filter(call => call.startsWith('open:')).length
  t.mock.timers.tick(HISTORY_STORE_RETRY_DELAYS_MS[0] * 2)
  assert.equal(calls.filter(call => call.startsWith('open:')).length, opens)
})

test('a recovered store resets the retry backoff', t => {
  const { service } = setup(t, { failOpens: 1 })
  service.start()
  assert.equal(service.store(), null)
  t.mock.timers.tick(HISTORY_STORE_RETRY_DELAYS_MS[0])
  assert.ok(service.store())
})

test('panel refreshes are throttled, catch-up scans are not', async t => {
  const { service, scans } = setup(t)
  service.start()
  await service.refreshLocalUsage({ catchUp: true })
  assert.equal(scans(), 1)
  await service.refreshLocalUsage()
  assert.equal(scans(), 1)
  t.mock.timers.tick(LOCAL_USAGE_MIN_SCAN_INTERVAL_MS)
  await service.refreshLocalUsage()
  assert.equal(scans(), 2)
})

test('a scan in flight is shared instead of starting another', async t => {
  const { service, scans } = setup(t)
  service.start()
  const first = service.refreshLocalUsage({ catchUp: true })
  assert.ok(service.pendingScan())
  const second = service.refreshLocalUsage({ catchUp: true })
  await Promise.all([first, second])
  assert.equal(scans(), 1)
  assert.equal(service.pendingScan(), null)
})

test('imported records broadcast once and a pending scan continues shortly', async t => {
  const { service, calls, scans } = setup(t, { scan: () => ({ recordsImported: 3, bytesRead: 10, pending: true }) })
  service.start()
  await service.refreshLocalUsage({ catchUp: true })
  assert.equal(calls.filter(call => call === 'historyUpdated').length, 1)
  t.mock.timers.tick(LOCAL_USAGE_CATCH_UP_DELAY_MS)
  await settle()
  assert.equal(scans(), 2)
})

test('the regular tick scans without a panel request', async t => {
  const { service, scans } = setup(t)
  service.start()
  t.mock.timers.tick(LOCAL_USAGE_TICK_MS)
  await settle()
  assert.equal(scans(), 1)
})

test('the prune interval expires history and XP activity', async t => {
  const { service, calls } = setup(t)
  service.start()
  t.mock.timers.tick(HISTORY_PRUNE_INTERVAL_MS)
  await settle()
  assert.ok(calls.includes('prune'))
  assert.ok(calls.includes('xp-prune'))
})

test('dispose stops deferred work, retries, catch-up scans and pruning', async t => {
  const pending = setup(t, { scan: () => ({ recordsImported: 0, bytesRead: 10, pending: true }) })
  pending.service.start()
  await pending.service.refreshLocalUsage({ catchUp: true })
  pending.service.dispose()
  pending.service.dispose()
  assert.equal(pending.service.store(), null)
  assert.equal(pending.calls.filter(call => call === 'store.close').length, 1)
  t.mock.timers.tick(HISTORY_PRUNE_INTERVAL_MS)
  await settle()
  assert.equal(pending.scans(), 1)
  assert.ok(!pending.calls.includes('deferred'))
  assert.ok(!pending.calls.includes('prune'))
})

test('dispose cancels a pending open retry', t => {
  const { service, calls } = setup(t, { failOpens: 10 })
  service.start()
  const opens = calls.filter(call => call.startsWith('open:')).length
  service.dispose()
  t.mock.timers.tick(HISTORY_STORE_RETRY_DELAYS_MS[0] * 2)
  assert.equal(calls.filter(call => call.startsWith('open:')).length, opens)
})

// 上面的測試看不出 timer 是否清掉：dispose 同時把 reader 與 store 設成 null，殘留的回呼什麼都不做。
test('dispose clears the scan tick', t => {
  const { service, ticks } = setup(t)
  service.start()
  t.mock.timers.tick(LOCAL_USAGE_TICK_MS)
  assert.equal(ticks(), 1)
  service.dispose()
  t.mock.timers.tick(LOCAL_USAGE_TICK_MS * 3)
  assert.equal(ticks(), 1)
})

test('dispose clears a scheduled catch-up scan, so it cannot run against a restarted service', async t => {
  const { service, scans } = setup(t, { scan: () => ({ recordsImported: 0, bytesRead: 10, pending: true }) })
  service.start()
  await service.refreshLocalUsage({ catchUp: true })
  service.dispose()
  service.start()
  t.mock.timers.tick(LOCAL_USAGE_CATCH_UP_DELAY_MS)
  await settle()
  assert.equal(scans(), 1)
})

test('dispose clears the XP activity prune along with the history prune', t => {
  const { service, calls } = setup(t)
  service.start()
  service.dispose()
  t.mock.timers.tick(HISTORY_PRUNE_INTERVAL_MS)
  assert.ok(!calls.includes('xp-prune'))
})
