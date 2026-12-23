import assert from 'node:assert/strict'
import { afterEach, test, type TestContext } from 'node:test'
import { ref } from 'vue'
import { installBackend } from '../src/backend.ts'
import { useUsagePolling } from '../src/composables/useUsagePolling.ts'
import { useAgentStore } from '../src/stores/agentStore.ts'
import { FakeStorage } from './support/agent-store-harness.mts'
import { flush, mountComposable, useFakeBackend } from './support/composable-mount.mts'

const INTERVAL = 5_000
const HISTORY_DELAY = 1_000
const fakeDocument = { hidden: false }
Object.assign(globalThis, { document: fakeDocument, localStorage: new FakeStorage(), addEventListener: () => {}, removeEventListener: () => {} })

afterEach(() => {
  installBackend(undefined)
  fakeDocument.hidden = false
})

function setup(t: TestContext, options: { active?: boolean; blocks?: () => Promise<unknown> } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 })
  const live = new Set<unknown>()
  const set = globalThis.setInterval
  const clear = globalThis.clearInterval
  globalThis.setInterval = ((callback: () => void, ms?: number) => {
    const handle = set(callback, ms)
    if (ms === INTERVAL) live.add(handle)
    return handle
  }) as typeof setInterval
  globalThis.clearInterval = ((handle?: Parameters<typeof clearInterval>[0]) => {
    live.delete(handle)
    clear(handle)
  }) as typeof clearInterval
  const fake = useFakeBackend(options.blocks ? { getUsageBlocks: options.blocks } : { getUsageBlocks: () => Promise.resolve([]) })
  const active = ref(options.active ?? true)
  const { result, unmount } = mountComposable(() => {
    useAgentStore().quotaRefreshMs = INTERVAL
    return useUsagePolling(() => active.value)
  })
  const elapse = async (ms: number) => {
    t.mock.timers.tick(ms)
    await flush()
  }
  return {
    result, unmount, active, fake, elapse,
    liveIntervals: () => live.size,
    quotaReads: () => fake.callsOf('getQuotaUsage').length,
    blockReads: () => fake.callsOf('getUsageBlocks').length,
  }
}

test('nothing is read while the tab is inactive; activating reads at once and then polls', async t => {
  const h = setup(t, { active: false })
  await h.elapse(INTERVAL * 3)
  assert.deepEqual([h.quotaReads(), h.blockReads(), h.liveIntervals()], [0, 0, 0])
  h.active.value = true
  await flush()
  assert.deepEqual([h.quotaReads(), h.blockReads()], [1, 1])
  await h.elapse(INTERVAL)
  assert.equal(h.quotaReads(), 2)
  h.unmount()
})

test('the interval comes from the store', async t => {
  const h = setup(t)
  await flush()
  await h.elapse(INTERVAL - 1)
  assert.equal(h.quotaReads(), 1)
  await h.elapse(1)
  assert.equal(h.quotaReads(), 2)
  h.unmount()
})

test('deactivating stops polling and reactivating does not stack timers', async t => {
  const h = setup(t)
  await flush()
  h.active.value = false
  await flush()
  await h.elapse(INTERVAL * 3)
  assert.deepEqual([h.quotaReads(), h.liveIntervals()], [1, 0])
  h.active.value = true
  await flush()
  assert.equal(h.liveIntervals(), 1)
  await h.elapse(INTERVAL)
  assert.equal(h.quotaReads(), 3)
  h.unmount()
})

test('a hidden document skips the poll and resumes when visible', async t => {
  const h = setup(t)
  await flush()
  fakeDocument.hidden = true
  await h.elapse(INTERVAL * 3)
  assert.equal(h.quotaReads(), 1)
  fakeDocument.hidden = false
  await h.elapse(INTERVAL)
  assert.equal(h.quotaReads(), 2)
  h.unmount()
})

test('a history update re-reads the blocks without polling the quota again', async t => {
  const h = setup(t)
  await flush()
  h.fake.emit('onHistoryUpdated')
  await h.elapse(HISTORY_DELAY - 1)
  assert.equal(h.blockReads(), 1)
  await h.elapse(1)
  assert.deepEqual([h.blockReads(), h.quotaReads()], [2, 1])
  h.active.value = false
  await flush()
  h.fake.emit('onHistoryUpdated')
  await h.elapse(HISTORY_DELAY)
  assert.equal(h.blockReads(), 2)
  h.unmount()
})

test('block reads never overlap', async t => {
  let release!: (value: unknown) => void
  const h = setup(t, { blocks: () => new Promise(resolve => { release = resolve }) })
  await flush()
  h.fake.emit('onHistoryUpdated')
  await h.elapse(HISTORY_DELAY)
  assert.equal(h.blockReads(), 1)
  release([])
  await flush()
  h.fake.emit('onHistoryUpdated')
  await h.elapse(HISTORY_DELAY)
  assert.equal(h.blockReads(), 2)
  h.unmount()
})

test('a failed or malformed block read keeps the last reading and does not stop later reads', async t => {
  const block = { startedAt: 1 }
  const replies: Array<() => Promise<unknown>> = [
    () => Promise.resolve([block]),
    () => Promise.reject(new Error('down')),
    () => Promise.resolve({ error: 'nope' }),
    () => Promise.resolve([]),
  ]
  const h = setup(t, { blocks: () => replies.shift()!() })
  await flush()
  assert.deepEqual(h.result.usageBlocks.value, [block])
  for (let round = 0; round < 2; round += 1) {
    h.fake.emit('onHistoryUpdated')
    await h.elapse(HISTORY_DELAY)
    assert.deepEqual(h.result.usageBlocks.value, [block])
  }
  h.fake.emit('onHistoryUpdated')
  await h.elapse(HISTORY_DELAY)
  assert.deepEqual(h.result.usageBlocks.value, [])
  h.unmount()
})

test('unmounting clears the interval and the pending history re-read', async t => {
  const h = setup(t)
  await flush()
  h.fake.emit('onHistoryUpdated')
  h.unmount()
  assert.equal(h.liveIntervals(), 0)
  await h.elapse(INTERVAL * 3)
  assert.deepEqual([h.quotaReads(), h.blockReads()], [1, 1])
})
