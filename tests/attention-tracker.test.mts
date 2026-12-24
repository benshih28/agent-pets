import assert from 'node:assert/strict'
import test from 'node:test'
import { AttentionTracker } from '../electron/attention-tracker.ts'
import { SESSION_STALE_MS } from '#shared/utils/session-lifecycle.ts'

const ev = (state: string, sessionId = 's1', source = 'claude') => ({ source, sessionId, state })

test('counts go down when the wait clears, instead of accumulating', () => {
  const tracker = new AttentionTracker()
  tracker.observeEvent(ev('waiting-input'))
  tracker.observeEvent(ev('waiting-permission', 's2'))
  assert.deepEqual(tracker.summary(), { permission: 0, external: 1, input: 1, total: 2 })
  tracker.observeEvent(ev('thinking'))
  tracker.observeEvent(ev('idle', 's2'))
  assert.equal(tracker.summary().total, 0)
})

test('repeated events for one wait are one item', () => {
  const tracker = new AttentionTracker()
  for (let i = 0; i < 5; i += 1) tracker.observeEvent(ev('waiting-input'))
  assert.equal(tracker.summary().input, 1)
})

test('a broker request and its waiting-permission event count once', () => {
  const tracker = new AttentionTracker()
  tracker.observeEvent(ev('waiting-permission', 'ses', 'opencode-cli'))
  tracker.setRequests([{ requestId: 'r1', agentId: 'opencode-cli', sessionId: 'ses' }])
  assert.deepEqual(tracker.summary(), { permission: 1, external: 0, input: 0, total: 1 })
  tracker.setRequests([])
  assert.equal(tracker.summary().external, 1)
})

test('stale waits expire and test events are ignored', () => {
  const tracker = new AttentionTracker()
  tracker.observeEvent(ev('waiting-input'), 0)
  assert.equal(tracker.summary(31 * 60_000).total, 0)
  assert.equal(tracker.observeEvent({ ...ev('waiting-input'), originalEvent: 'AgentPetsIntegrationTest' }), false)
})

test('a wait leaves the tray exactly when the pet takes its session for offline', () => {
  const tracker = new AttentionTracker()
  assert.equal(tracker.nextExpiryIn(0), null)
  tracker.observeEvent(ev('waiting-input'), 1_000)
  tracker.observeEvent(ev('waiting-input', 's2'), 5_000)
  const expiry = 5_000 + tracker.nextExpiryIn(5_000)!
  assert.equal(expiry, 1_000 + SESSION_STALE_MS + 1)
  assert.equal(tracker.summary(expiry - 1).input, 2)
  assert.equal(tracker.summary(expiry).input, 1)
  assert.equal(tracker.nextExpiryIn(5_000), SESSION_STALE_MS + 1)
  // 時鐘往回調很多時，延遲仍在 setTimeout 的上限之內。
  assert.equal(tracker.nextExpiryIn(5_000 - 400 * 86_400_000), SESSION_STALE_MS + 1)
})
