import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { effectScope, nextTick } from 'vue'
import { createAgentStoreHarness, type AgentStoreHarness } from './support/agent-store-harness.mts'
import { useRecurringWork } from '../src/composables/useRecurringWork.ts'

const globals = globalThis as unknown as { document?: unknown }
let harness: AgentStoreHarness | null = null

afterEach(() => {
  harness?.dispose()
  harness = null
  globals.document = undefined
})

async function setup(isPanelWindow = false) {
  harness = createAgentStoreHarness()
  mock.timers.reset()
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 })
  let onVisibility: (() => void) | null = null
  const page = {
    hidden: false,
    addEventListener: (_type: string, listener: () => void) => { onVisibility = listener },
    removeEventListener: () => { onVisibility = null },
  }
  globals.document = page
  const { store } = harness
  const calls = { sweep: 0, quota: 0 }
  store.$onAction(({ name }) => {
    if (name === 'cleanupStale') calls.sweep += 1
    if (name === 'refreshQuota') calls.quota += 1
  })
  const scope = effectScope()
  const work = scope.run(() => useRecurringWork(isPanelWindow))!
  work.start()
  return {
    store,
    calls,
    setHidden: (hidden: boolean) => { page.hidden = hidden; onVisibility?.() },
    stop: () => { work.stop(); scope.stop() },
    send: async (state: 'thinking' | 'success') => {
      store.handleEvent({ source: 'claude', sessionId: 's', state, timestamp: Date.now() })
      await nextTick()
    },
  }
}

test('quiet sessions are swept each minute, each second while a success is showing', async () => {
  const work = await setup()
  mock.timers.tick(60_000)
  assert.equal(work.calls.sweep, 1)
  await work.send('success')
  mock.timers.tick(1_000)
  assert.equal(work.calls.sweep, 2)
  // 成功期限到了之後回到分鐘級。
  for (let second = 0; second < 5; second += 1) {
    mock.timers.tick(1_000)
    await nextTick()
  }
  assert.equal(work.store.currentState, 'idle')
  const afterSuccess = work.calls.sweep
  mock.timers.tick(30_000)
  assert.equal(work.calls.sweep, afterSuccess)
  work.stop()
})

test('quota is polled only for quota sessions in the pet window, and not while hidden', async () => {
  const work = await setup()
  mock.timers.tick(work.store.quotaRefreshMs)
  assert.equal(work.calls.quota, 0)
  await work.send('thinking')
  assert.equal(work.calls.quota, 1)
  mock.timers.tick(work.store.quotaRefreshMs)
  assert.equal(work.calls.quota, 2)
  work.setHidden(true)
  mock.timers.tick(work.store.quotaRefreshMs * 3)
  assert.equal(work.calls.quota, 2)
  const before = { ...work.calls }
  work.setHidden(false)
  assert.deepEqual(work.calls, { sweep: before.sweep + 1, quota: before.quota + 1 })
  work.stop()
  const stopped = { ...work.calls }
  mock.timers.tick(work.store.quotaRefreshMs * 3)
  assert.deepEqual(work.calls, stopped)
})

test('the panel window never polls quota', async () => {
  const work = await setup(true)
  await work.send('thinking')
  mock.timers.tick(work.store.quotaRefreshMs)
  assert.equal(work.calls.quota, 0)
  work.stop()
})

test('a hidden window still settles sessions, because plugins and MCP read the state it works out', async () => {
  const work = await setup()
  await work.send('success')
  work.setHidden(true)
  mock.timers.tick(5_000)
  assert.equal(work.store.currentState, 'idle')
  work.stop()
})
