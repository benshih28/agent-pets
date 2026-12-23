import assert from 'node:assert/strict'
import test from 'node:test'
import { evictionCandidate } from '../src/utils/session-eviction.ts'
import { LegacySessionHeap } from './support/legacy-session-heap.mts'
import type { AgentSession, AgentState } from '#shared/types/agent.ts'

const states: AgentState[] = ['offline', 'idle', 'thinking', 'tool-running', 'waiting-permission', 'waiting-input', 'success', 'error']

function random(seed: number): () => number {
  let value = seed >>> 0
  return () => {
    value = (value + 0x6D2B79F5) >>> 0
    let next = value
    next = Math.imul(next ^ (next >>> 15), next | 1)
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61)
    return ((next ^ (next >>> 14)) >>> 0) / 0x1_0000_0000
  }
}

function upsert(sessions: Map<string, AgentSession>, incoming: AgentSession, maximum: number): string | null {
  let evicted: string | null = null
  if (!sessions.has(incoming.key) && sessions.size >= maximum) {
    evicted = evictionCandidate(sessions.values())?.key ?? null
    if (evicted) sessions.delete(evicted)
  }
  sessions.set(incoming.key, incoming)
  return evicted
}

function snapshot(entries: Iterable<AgentSession>): Array<[string, AgentState, number]> {
  return [...entries].map(session => [session.key, session.state, session.lastSeenAt])
}

test('the linear scan evicts exactly what the indexed heap did across random operation streams', () => {
  const nextRandom = random(18_040)
  for (let batch = 0; batch < 1_000; batch += 1) {
    const limit = 4 + Math.floor(nextRandom() * 20)
    const current = new Map<string, AgentSession>()
    const legacy = new LegacySessionHeap<AgentSession>()
    for (let step = 0; step < 120; step += 1) {
      const where = `batch ${batch}, step ${step}`
      const key = `session-${Math.floor(nextRandom() * (limit + 12))}`
      const state = states[Math.floor(nextRandom() * states.length)]
      const lastSeenAt = Math.floor(nextRandom() * 12)
      const operation = Math.floor(nextRandom() * 4)
      const existing = current.get(key)
      if (operation === 0) {
        current.delete(key)
        legacy.delete(key)
      } else if (operation === 1 && existing) {
        // 就地改狀態：新做法沒有第二份索引要通知。
        Object.assign(existing, { state, lastSeenAt })
        Object.assign(legacy.get(key) as AgentSession, { state, lastSeenAt })
        legacy.updatePriority(key, state, lastSeenAt)
      } else {
        const incoming: AgentSession = { key, source: 'codex', sessionId: key, state, lastSeenAt }
        const expected = legacy.upsert({ ...incoming }, limit)?.key ?? null
        assert.equal(upsert(current, { ...incoming }, limit), expected, where)
      }
      assert.deepEqual(snapshot(current.values()), snapshot(legacy.values()), where)
    }
  }
})

test('offline sessions go first, then the oldest, then the earliest inserted', () => {
  const sessions = new Map<string, AgentSession>()
  const create = (key: string, state: AgentState, lastSeenAt: number): AgentSession => ({
    key, source: 'codex', sessionId: key, state, lastSeenAt,
  })
  upsert(sessions, create('a', 'thinking', 1), 3)
  upsert(sessions, create('b', 'offline', 4), 3)
  upsert(sessions, create('c', 'offline', 4), 3)
  Object.assign(sessions.get('a') as AgentSession, { state: 'offline', lastSeenAt: 4 })
  assert.equal(upsert(sessions, create('d', 'idle', 10), 3), 'a')
  sessions.delete('b')
  upsert(sessions, create('b', 'offline', 4), 3)
  assert.equal(upsert(sessions, create('e', 'error', 11), 3), 'c')
  assert.deepEqual([...sessions.keys()], ['d', 'b', 'e'])
})
