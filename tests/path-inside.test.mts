import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createUsageScanCache, filesUnder } from '../electron/local-usage/walk.ts'
import { relativeInside } from '../electron/path-inside.ts'
import { tempDirectory } from './support/temp-dir.mts'

test('containment is decided by path segments, not by a leading ".."', () => {
  for (const [root, target, expected] of [
    ['/r', '/r', ''], ['/r', '/r/a', 'a'], ['/r', '/r/..foo/a', '..foo/a'], ['/r', '/r/a:b', 'a:b'],
    ['/r', '/', null], ['/r', '/rx', null], ['/r', '/r/../x', null],
  ] as const) assert.equal(relativeInside(root, target, path.posix), expected, target)
  for (const [target, expected] of [['C:\\r\\..foo', '..foo'], ['D:\\r\\a', null], ['C:\\x', null]] as const) {
    assert.equal(relativeInside('C:\\r', target, path.win32), expected, target)
  }
})

test('usage files are found in every directory name the system allows', async t => {
  const root = tempDirectory(t, 'agent-pets-walk-')
  const names = process.platform === 'win32' ? ['ok', '..foo'] : ['ok', '..foo', 'a:b']
  for (const name of names) {
    fs.mkdirSync(path.join(root, name))
    fs.writeFileSync(path.join(root, name, 'f.jsonl'), '{}\n')
  }
  const files = await filesUnder(root, 100, 0, createUsageScanCache(), false, Date.now())
  assert.deepEqual(files.map(file => path.basename(path.dirname(file.path))).sort(), [...names].sort())
})
