import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import test from 'node:test'
import { tempDirectory } from './support/temp-dir.mts'

test('tempDirectory removes the directory only after every cleanup the test registered', async t => {
  let directory = ''
  const present: boolean[] = []
  await t.test('uses a directory', inner => {
    directory = tempDirectory(inner)
    inner.after(() => present.push(fs.existsSync(directory)))
  })
  assert.deepEqual(present, [true])
  assert.equal(fs.existsSync(directory), false)
})
