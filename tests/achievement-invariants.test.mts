import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { AchievementStore } from '../electron/achievements.ts'
import type { AgentState, AgentStatusEvent } from '#shared/types/agent.ts'
import { dumpDatabase, queryDatabase, seededRandom } from './support/seeded.mts'
import { tempDirectory } from './support/temp-dir.mts'

const HOUR = 60 * 60 * 1000
const BASE = Date.UTC(2026, 0, 1, 0)
const NOW = BASE + 90 * 24 * HOUR
const PETS = ['aang-airbender', 'wolf', 'plugin:skin-pack:winter-fox']
const STATES: AgentState[] = ['idle', 'thinking', 'success', 'error']

function assertCounters(path: string): void {
  queryDatabase(path, prepare => {
    const stored = prepare('SELECT * FROM pet_counters ORDER BY pet_id').all().map(row => ({ ...row }))
    const recomputed = prepare(`
      SELECT pet_id, SUM(completed) AS completed_sessions, SUM(rows) AS token_rows,
             SUM(estimated) AS token_estimated, SUM(total) AS token_total
      FROM (
        SELECT pet_id, 1 AS completed, 0 AS rows, 0 AS estimated, 0 AS total FROM completed_sessions
        UNION ALL
        SELECT pet_id, 0, 1, quality = 'estimated', input_tokens + output_tokens FROM token_usage
      )
      GROUP BY pet_id ORDER BY pet_id
    `).all().map(row => ({ ...row }))
    assert.deepEqual(stored, recomputed)
  })
}

for (const seed of [11, 12, 13]) {
  test(`random achievement operations (seed ${seed}) are idempotent and keep counters recomputable`, (t) => {
    const directory = tempDirectory(t, 'agent-pets-achievement-invariants-')
    const path = join(directory, 'achievements.sqlite')
    const store = new AchievementStore(path, {
      now: () => NOW,
      localDate: timestamp => new Date(timestamp).toISOString().slice(0, 10),
      localHour: timestamp => new Date(timestamp).getUTCHours(),
    })
    const random = seededRandom(seed)
    const event = (): AgentStatusEvent => {
      const sourceEventId = random.chance(0.6) ? `event-${random.int(80)}` : undefined
      return {
        source: random.pick(['codex', 'claude', 'claude-desktop', 'opencode-cli'] as const),
        sessionId: `session-${random.int(60)}`,
        state: random.pick(STATES),
        timestamp: BASE + random.int(60 * 24) * HOUR,
        ...(sourceEventId ? { sourceEventId } : {}),
        ...(random.chance(0.4)
          ? { tokenUsage: { quality: random.pick(['exact', 'estimated'] as const), input: random.int(90_000), output: random.int(9_000) } }
          : {}),
      }
    }
    try {
      for (let index = 0; index < 250; index += 1) {
        const kind = random.int(10)
        let apply: () => { changed?: boolean; length?: number }
        if (kind < 7) {
          const value = event()
          const petId = random.pick(PETS)
          apply = () => store.recordEvent(value, petId)
        } else if (kind < 9) {
          const facts = Array.from({ length: random.int(4) }, () => ({
            petId: random.pick(PETS),
            source: random.pick(['codex', 'gemini']),
            sessionId: `session-${random.int(60)}`,
            adapterId: random.pick(['codex', 'gemini']),
            completedAt: BASE + random.int(60 * 24) * HOUR,
          }))
          apply = () => store.reconcileCompletedSessions(facts)
        } else {
          const records = Array.from({ length: random.int(5) }, () => ({
            adapterId: random.pick(['codex', 'claude-code']),
            sourceEventId: `local-${random.int(20)}`,
            occurredAt: BASE + random.int(60 * 24) * HOUR,
            input: random.int(50_000),
            output: random.int(5_000),
          }))
          // 同一批內同一 id 出現多次時以最後一筆為準，重送整批才是同一個事件。
          const unique = [...new Map(records.map(record => [`${record.adapterId}:${record.sourceEventId}`, record])).values()]
          const petId = random.pick(PETS)
          apply = () => {
            const synced = store.syncLocalTokenUsage(unique, { compactBefore: BASE + index * HOUR })
            const unlocks = store.evaluateTokenAchievements(petId)
            return { changed: synced.changed || unlocks.length > 0 }
          }
        }
        apply()
        const before = dumpDatabase(path)
        const replay = apply()
        assert.equal(Boolean(replay.changed ?? replay.length), false, `replay #${index}`)
        assert.deepEqual(dumpDatabase(path), before, `replay #${index}`)
        assertCounters(path)
      }
      queryDatabase(path, prepare => {
        assert.ok(prepare('SELECT 1 FROM achievement_unlocks').all().length > 0)
        assert.ok(prepare('SELECT 1 FROM token_usage').all().length > 0)
        assert.ok(prepare('SELECT 1 FROM local_token_usage').all().length > 0)
      })
    } finally {
      store.close()
    }
  })
}
