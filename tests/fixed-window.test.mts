import assert from 'node:assert/strict'
import test from 'node:test'
import { createFixedWindow } from '../electron/fixed-window.ts'

test('fixed window admits up to the limit, then reopens after the window or a backwards clock', () => {
  const window = createFixedWindow(2, 1_000)
  const at = (...times: number[]) => times.map(time => window.admit(time))
  assert.deepEqual(at(5_000, 5_999, 5_999), [true, true, false])
  assert.deepEqual(at(6_000, 6_000, 6_999), [true, true, false])
  assert.deepEqual(at(100, 100, 100), [true, true, false], 'a clock moved back starts a new window')
  assert.equal(window.expired(1_099), false)
  assert.equal(window.expired(1_100), true)
})
