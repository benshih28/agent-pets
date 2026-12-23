import assert from 'node:assert/strict'
import test from 'node:test'
import { evictOldest } from '#shared/utils/bounded-map.ts'

test('eviction leaves exactly the newest entries, whatever the overshoot', () => {
  for (let size = 0; size <= 8; size += 1) {
    for (let limit = 0; limit <= 8; limit += 1) {
      const keys = Array.from({ length: size }, (_, index) => index)
      const map = new Map(keys.map(key => [key, key]))
      const set = new Set(keys)
      evictOldest(map, limit)
      evictOldest(set, limit)
      const kept = limit === 0 ? [] : keys.slice(-limit)
      assert.deepEqual([...map.keys()], kept)
      assert.deepEqual([...set], kept)
    }
  }
})
