import test from 'node:test'
import assert from 'node:assert/strict'
import { activeTimeAwards, advanceActivity, advanceStreak } from '../electron/progression/rules.ts'

const MINUTE = 60_000

test('active time accrues only from an active state, truncated per gap, and never rewinds', () => {
  const start = advanceActivity(null, 'thinking', 0)
  const next = advanceActivity(start, 'idle', 60 * MINUTE)
  assert.equal(next.activeMs, 5 * MINUTE)
  assert.equal(advanceActivity(next, 'thinking', 90 * MINUTE).activeMs, 5 * MINUTE)
  assert.equal(advanceActivity(next, 'thinking', 0).lastSeenAt, 60 * MINUTE)
  assert.equal(advanceActivity(null, 'not-a-state', 0).lastState, 'idle')
})

test('active time awards are the unpaid whole intervals up to the session cap', () => {
  const activity = (activeMs: number, awardedPoints: number) =>
    ({ activeMs, awardedPoints, lastState: 'thinking' as const, lastSeenAt: 0 })
  assert.deepEqual(activeTimeAwards('s', activity(29 * MINUTE, 0)), [])
  assert.deepEqual(activeTimeAwards('s', activity(95 * MINUTE, 2)).map(fact => fact.key), ['active:s:2', 'active:s:3'])
  assert.equal(activeTimeAwards('s', activity(100 * 60 * MINUTE, 0)).length, 5)
})

test('streak advances from the previous local date only and ignores same or earlier days', () => {
  const previous = { currentStreak: 3, lastActiveLocalDate: '2026-03-08' }
  assert.equal(advanceStreak(previous, '2026-03-08', 'codex'), null)
  assert.equal(advanceStreak(previous, '2026-03-01', 'codex'), null)
  assert.equal(advanceStreak(previous, '2026-03-09', 'codex')?.currentStreak, 4)
  assert.equal(advanceStreak(previous, '2026-03-09', 'codex')?.award?.key, 'streak:2026-03-09')
  assert.deepEqual(advanceStreak(previous, '2026-03-11', 'codex'), {
    currentStreak: 1,
    lastActiveLocalDate: '2026-03-11',
    award: null,
  })
})
