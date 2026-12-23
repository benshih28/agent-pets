import assert from 'node:assert/strict'
import test from 'node:test'
import { timestamp } from '../electron/local-usage/format.ts'

test('seconds and milliseconds are times; a number too large to be a date is not', () => {
  const at = Date.UTC(2026, 7, 13)
  assert.equal(timestamp(at, undefined), at)
  assert.equal(timestamp(at / 1_000, undefined), at)
  for (const value of [at * 1_000, at * 1_000_000, Number.MAX_VALUE]) assert.equal(timestamp(value, undefined), undefined)
})
