import test from 'node:test'
import assert from 'node:assert/strict'
import { planEvent, planLocalUsage, planReconciled } from '../electron/achievements/rules.ts'

const calendar = { localDate: () => '2026-01-01', localHour: () => 3 }
const success = { source: 'claude' as const, sessionId: 's', state: 'success' as const, timestamp: 1, tokenUsage: { quality: 'exact' as const, input: 5 } }

test('a local-log source plans a completion but no live token fact', () => {
  const plan = planEvent(success, 'wolf', 1, calendar)
  assert.equal(plan.token, null)
  assert.equal(plan.nightOwl, true)
  assert.equal(plan.completion?.petId, 'wolf')
})

test('live and reconciled facts of the same session share one dedupe key', () => {
  const live = planEvent(success, 'wolf', 1, calendar).completion
  const reconciled = planReconciled(
    { petId: 'wolf', source: 'claude', sessionId: 's', adapterId: 'claude', completedAt: 1 },
    0, () => 0, calendar,
  )
  assert.ok(live)
  assert.deepEqual(reconciled?.completion.sessionKeys, live.sessionKeys)
  assert.equal(planReconciled(
    { petId: 'wolf', source: 'claude', sessionId: 's', adapterId: 'claude', completedAt: 1 },
    2, () => 0, calendar,
  ), null)
})

test('local usage clamps future timestamps and drops records older than the compaction cutoff', () => {
  const record = { adapterId: 'codex', sourceEventId: 'e', occurredAt: 500, input: 2, output: 3 }
  assert.equal(planLocalUsage(record, 100, 0)?.occurredAt, 100)
  assert.equal(planLocalUsage(record, 100, 0)?.total, 5)
  assert.equal(planLocalUsage(record, 1000, 501), null)
  assert.equal(planLocalUsage({ ...record, adapterId: 'other' }, 1000, 0), null)
})
