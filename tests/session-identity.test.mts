// 一個 session 是一筆紀錄：換資料夾、升級或關閉 agent 都不會讓它分裂或改掉結局。
import assert from 'node:assert/strict'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import type { AgentStatusEvent } from '#shared/types/agent.ts'
import { sessionScopes } from '#shared/utils/session-key.ts'
import { AchievementStore } from '../electron/achievements.ts'
import { HistoryStore } from '../electron/history.ts'
import { historySessionHash, historySessionPk } from '../electron/history/values.ts'
import { ProgressionStore } from '../electron/progression.ts'
import { hexDigest } from '../electron/safe-values.ts'
import type { SqliteStore } from '../electron/storage/sqlite.ts'
import { tempDirectory } from './support/temp-dir.mts'

const NOW = Date.UTC(2026, 7, 13, 12)
const PET = 'wolf'
const ID = '01a1c920-5aab-7890-83c5-dc49d939c6d9'
const A = { projectId: 'a'.repeat(32), project: '/work/app' }
const B = { projectId: 'b'.repeat(32), project: '/work/app/packages/ui' }

// 1.15.3 的固定格式，刻意寫死，不經過受測程式。
const legacyAchievementKey = (projectId: string) =>
  hexDigest(`session-v1:${PET}:claude:${ID}:${projectId}`, 48)

const event = (state: AgentStatusEvent['state'], secondsAgo: number, extra: Partial<AgentStatusEvent> = {}): AgentStatusEvent =>
  ({ adapterId: 'claude-code', source: 'claude', sessionId: ID, state, timestamp: NOW - secondsAgo * 1000, ...extra })

function open(t: TestContext) {
  const directory = tempDirectory(t, 'session-moves-')
  const history = new HistoryStore(path.join(directory, 'history.sqlite'), { now: () => NOW })
  const progression = new ProgressionStore(path.join(directory, 'progression.sqlite'), { now: () => NOW })
  const achievements = new AchievementStore(path.join(directory, 'achievements.sqlite'), { now: () => NOW })
  t.after(() => { history.close(); progression.close(); achievements.close() })
  const { database } = history as unknown as { database: SqliteStore }
  return { history, progression, achievements, database }
}

const daily = (database: SqliteStore) => database.prepare(`
  SELECT project_id, sessions_completed, sessions_failed, active_ms FROM daily_stats
  WHERE sessions_completed + sessions_failed + active_ms > 0 ORDER BY project_id
`).all().map(row => Object.values(row))

test('a session that changes folders stays one record in the project it started in', t => {
  const { history, database } = open(t)
  history.recordEvent(event('thinking', 100, A), PET, NOW)
  history.recordEvent(event('tool-running', 90, { ...B, toolName: 'Bash' }), PET, NOW)
  history.recordEvent(event('success', 80, B), PET, NOW)
  history.recordEvent(event('thinking', 70, A), PET, NOW)
  history.recordEvent(event('success', 60, { ...A, eventId: 'again' }), PET, NOW)

  const { items } = history.listSessions(PET, {})
  assert.equal(items.length, 1)
  assert.equal(items[0]!.projectId, A.projectId)
  assert.equal(items[0]!.projectLabel, 'app')
  assert.equal(items[0]!.durationMs, 40_000)
  assert.equal(history.getSessionDetail(PET, items[0]!.id)!.timeline.length, 5)
  assert.deepEqual(daily(database), [[A.projectId, 1, 0, 30_000]])
  history.rebuildDailyStats()
  assert.deepEqual(daily(database), [[A.projectId, 1, 0, 30_000]], 'a rebuild gives the same totals')
})

test('a failure in another folder is taken back when the session succeeds later', t => {
  const { history, database } = open(t)
  history.recordEvent(event('error', 100, A), PET, NOW)
  history.recordEvent(event('success', 90, B), PET, NOW)
  assert.deepEqual(daily(database), [[A.projectId, 1, 0, 0]])
  history.rebuildDailyStats()
  assert.deepEqual(daily(database), [[A.projectId, 1, 0, 0]])
})

test('a name that two projects can both use is still kept apart', t => {
  const { history, progression } = open(t)
  for (const sessionId of ['main', 'unknown']) {
    for (const project of [A, B]) {
      history.recordEvent(event('success', 100, { ...project, sessionId }), PET, NOW)
      progression.handleEvent(event('success', 100, { ...project, sessionId }), PET)
    }
  }
  assert.equal(history.listSessions(PET, {}).items.length, 4)
  assert.deepEqual(sessionScopes('main', 'p', ''), ['p'])
  assert.deepEqual(sessionScopes(ID.toUpperCase(), 'p', ''), ['', 'p'])
  assert.deepEqual(sessionScopes(ID, '', ''), [''])
})

test('a record written by an earlier version is continued, not duplicated', t => {
  const { history, database } = open(t)
  history.recordEvent(event('success', 100, A), PET, NOW)
  const legacy = historySessionPk('claude-code', 'claude', ID, A.projectId)
  database.prepare('UPDATE sessions SET session_pk = ?, external_session_id = ?').run(legacy, historySessionHash('claude-code', 'claude', ID, A.projectId))
  history.recordEvent(event('thinking', 90, A), PET, NOW)
  history.recordEvent(event('success', 80, { ...A, eventId: 'again' }), PET, NOW)
  const { items } = history.listSessions(PET, {})
  assert.deepEqual(items.map(item => item.id), [legacy])
  assert.equal(history.getSummary(PET).totals.sessionsCompleted, 1)
})

test('finishing in two folders earns the XP and the achievement count of one session', t => {
  const { history, progression, achievements } = open(t)
  const done = [event('success', 100, A), event('success', 90, { ...B, eventId: 'again' })]
  for (const item of done) {
    history.recordEvent(item, PET, NOW)
    progression.handleEvent(item, PET)
    achievements.recordEvent(item, PET)
  }
  const completed = progression.getRecentLedger(PET).filter(entry => entry.ruleId.endsWith('.session-completed'))
  assert.equal(completed.length, 1)
  const counted = () => (achievements as unknown as { database: SqliteStore }).database.prepare('SELECT COUNT(*) AS n FROM completed_sessions').get()!.n
  assert.equal(counted(), 1)
  achievements.reconcileCompletedSessions(history.getAchievementCompletedSessions(0))
  assert.equal(counted(), 1, 'the backfill from history adds nothing')
})

test('XP and achievements already granted under the earlier key are not granted again', t => {
  const { progression, achievements } = open(t)
  const xp = (progression as unknown as { database: SqliteStore }).database
  const ledger = (achievements as unknown as { database: SqliteStore }).database
  progression.handleEvent(event('success', 100, A), PET)
  xp.prepare("UPDATE xp_ledger SET idempotency_key = ?, ledger_id = 'old' WHERE rule_id LIKE '%.session-completed'")
    .run(`${PET}:completed:claude:${ID}:${A.projectId}`)
  assert.deepEqual(progression.handleEvent(event('success', 90, { ...A, eventId: 'again' }), PET).awards, [])

  achievements.recordEvent(event('success', 100, A), PET)
  const legacyKey = legacyAchievementKey(A.projectId)
  ledger.prepare('UPDATE completed_sessions SET session_key = ?').run(legacyKey)
  achievements.recordEvent(event('success', 90, { ...A, eventId: 'again' }), PET)
  assert.deepEqual(ledger.prepare('SELECT session_key FROM completed_sessions').all().map(row => row.session_key), [legacyKey])
})

test('closing the agent cancels only a turn that was still running', t => {
  const { history } = open(t)
  const outcomeAfter = (sessionId: string, states: AgentStatusEvent['state'][]) => {
    states.forEach((state, index) => history.recordEvent(event(state, 100 - index, { ...A, sessionId }), PET, NOW))
    return history.listSessions(PET, {}).items.find(item => item.id === historySessionPk('claude-code', 'claude', sessionId, A.projectId))?.outcome
  }
  assert.equal(outcomeAfter('done', ['thinking', 'success', 'idle', 'offline']), 'success')
  assert.equal(outcomeAfter('failed', ['thinking', 'error', 'offline']), 'error')
  assert.equal(outcomeAfter('killed', ['success', 'thinking', 'offline']), 'cancelled')
})
