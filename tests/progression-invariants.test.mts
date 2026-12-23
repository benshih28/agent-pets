import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { ProgressionStore } from '../electron/progression.ts'
import type { AgentState, AgentStatusEvent } from '#shared/types/agent.ts'
import { levelForTotalXp } from '#shared/types/progression.ts'
import { dateOffset } from '#shared/utils/local-date.ts'
import { dumpDatabase, queryDatabase, seededRandom } from './support/seeded.mts'
import { tempDirectory } from './support/temp-dir.mts'
import type { TestContext } from 'node:test'

const HOUR = 60 * 60 * 1000
const BASE = Date.UTC(2026, 0, 1, 0)
const PETS = ['aang-airbender', 'wolf', 'plugin:skin-pack:winter-fox']
const STATES: AgentState[] = ['idle', 'thinking', 'tool-running', 'success', 'error']
const localDate = (timestamp: number) => new Date(timestamp).toISOString().slice(0, 10)

function randomEvents(seed: number, count: number, ordered: boolean): { event: AgentStatusEvent; petId: string }[] {
  const random = seededRandom(seed)
  let clock = BASE
  return Array.from({ length: count }, () => {
    clock += random.chance(0.05) ? random.int(40) * HOUR : random.int(6 * 60_000)
    const projectId = random.pick([undefined, 'a'.repeat(32), 'b'.repeat(32)])
    return {
      petId: random.pick(PETS),
      event: {
        source: random.pick(['codex', 'claude'] as const),
        sessionId: `session-${random.int(5)}`,
        state: random.pick(STATES),
        timestamp: ordered || random.chance(0.8) ? clock : clock - random.int(96) * HOUR,
        ...(projectId ? { projectId } : {}),
      },
    }
  })
}

function withStore(t: TestContext, work: (store: ProgressionStore, path: string) => void): void {
  const directory = tempDirectory(t, 'agent-pets-progression-invariants-')
  const path = join(directory, 'progression.sqlite')
  const store = new ProgressionStore(path, { now: () => BASE, localDate })
  try {
    work(store, path)
  } finally {
    store.close()
  }
}

function money(path: string) {
  const { rows } = dumpDatabase(path) as { rows: Record<string, string[]> }
  return { ledger: rows.xp_ledger, progress: rows.pet_progress }
}

// 較早日期的遲到事件不回推 streak，所以只有「依到達順序不倒退」的日期進入集合。
function streaksFrom(dates: string[]): { current: number; longest: number } {
  const accepted: string[] = []
  for (const date of dates) {
    if (accepted.length === 0 || date > accepted.at(-1)!) accepted.push(date)
  }
  let current = 0
  let longest = 0
  for (const [index, date] of accepted.entries()) {
    current = index > 0 && accepted[index - 1] === dateOffset(date, -1) ? current + 1 : 1
    longest = Math.max(longest, current)
  }
  return { current, longest }
}

for (const [seed, ordered] of [[1, true], [2, true], [3, false], [4, false]] as const) {
  test(`random ${ordered ? 'ordered' : 'shuffled'} events (seed ${seed}) keep XP, level and streak invariants`, (t) => {
    withStore(t, (store, path) => {
      const history: { event: AgentStatusEvent; petId: string }[] = []
      const levels = new Map<string, number>()
      const completedDates = new Map<string, string[]>()
      const random = seededRandom(seed + 1000)
      for (const [index, step] of randomEvents(seed, 400, ordered).entries()) {
        const result = store.handleEvent(step.event, step.petId)
        history.push(step)
        assert.ok(result.snapshot.level >= (levels.get(step.petId) ?? 1))
        assert.equal(result.snapshot.level, levelForTotalXp(result.snapshot.totalXp))
        levels.set(step.petId, result.snapshot.level)
        if (step.event.state === 'success') {
          completedDates.set(step.petId, [...completedDates.get(step.petId) ?? [], localDate(step.event.timestamp)])
        }

        const before = money(path)
        assert.deepEqual(store.handleEvent(step.event, step.petId).awards, [], `immediate replay #${index}`)
        assert.deepEqual(money(path), before)
        const old = random.pick(history)
        assert.deepEqual(store.handleEvent(old.event, old.petId).awards, [], `late replay #${index}`)
        assert.deepEqual(money(path), before)
      }

      queryDatabase(path, prepare => {
        const totals = prepare(`
          SELECT p.total_xp, COALESCE(SUM(l.amount), 0) AS ledger FROM pet_progress p
          LEFT JOIN xp_ledger l ON l.pet_id = p.pet_id GROUP BY p.pet_id
        `).all()
        for (const row of totals) assert.equal(row.total_xp, row.ledger)
        const duplicates = prepare('SELECT idempotency_key FROM xp_ledger GROUP BY idempotency_key HAVING COUNT(*) > 1').all()
        assert.equal(duplicates.length, 0)
        const unscoped = prepare("SELECT 1 FROM xp_ledger WHERE idempotency_key NOT LIKE pet_id || ':%'").all()
        assert.equal(unscoped.length, 0)
      })

      for (const petId of PETS) {
        const expected = streaksFrom(completedDates.get(petId) ?? [])
        const snapshot = store.getSnapshot(petId)
        assert.equal(snapshot.currentStreak, expected.current, petId)
        assert.equal(snapshot.longestStreak, expected.longest, petId)
      }
    })
  })
}
