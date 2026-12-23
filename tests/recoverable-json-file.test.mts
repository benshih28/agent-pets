import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test, { type TestContext } from 'node:test'
import { RecoverableJsonFile } from '../electron/storage/json-file.ts'
import { SKIP_WITHOUT_FILE_SYMLINKS } from './support/fs-capabilities.mts'
import { withFsFailure } from './support/fs-failure.mts'
import { tempDirectory } from './support/temp-dir.mts'

function setup(t: TestContext, content?: string, irregular: 'refuse' | 'set-aside' = 'refuse') {
  const directory = tempDirectory(t, 'recoverable-json-')
  const file = path.join(directory, 'data.json')
  if (content !== undefined) fs.writeFileSync(file, content)
  const open = () => new RecoverableJsonFile<number[]>(file, {
    maxBytes: 1024,
    parse: value => {
      if (!Array.isArray(value)) return null
      const numbers = value.filter(item => typeof item === 'number')
      return { value: numbers, complete: numbers.length === value.length }
    },
    empty: () => [],
    irregular,
    unsafeError: () => new Error('refused'),
  })
  const backups = () => fs.readdirSync(directory).filter(name => name.startsWith('data.json.corrupt-')).map(name => fs.readFileSync(path.join(directory, name), 'utf8'))
  return { directory, file, open, backups, text: () => fs.readFileSync(file, 'utf8') }
}

test('a file that cannot be read for a moment is not overwritten with defaults and is read again later', async t => {
  const h = setup(t, '[1,2]')
  const store = h.open()
  await withFsFailure('openSync', target => target === h.file, () => {
    assert.deepEqual(store.get(), [])
    assert.equal(store.mayMissData(), true)
    assert.throws(() => store.write([9]), /refused/)
  })
  assert.throws(() => store.write([9]), /refused/, 'the caller still holds the defaults of the failed read')
  assert.equal(h.text(), '[1,2]')
  assert.deepEqual(store.get(), [1, 2])
  store.write([1, 2, 3])
  assert.deepEqual(JSON.parse(h.text()), [1, 2, 3])
  assert.deepEqual(h.backups(), [])
})

test('content that is only partly understood is backed up before the first write', t => {
  const h = setup(t, '[1,"future"]')
  const store = h.open()
  assert.deepEqual(store.get(), [1])
  assert.equal(store.mayMissData(), true)
  store.write([1, 2])
  store.write([1, 2, 3])
  assert.deepEqual(h.backups(), ['[1,"future"]'])
  assert.equal(h.open().mayMissData(), true, 'the backup may hold what the file lost')
})

test('a write that fails after the backup leaves the original in place', async t => {
  const h = setup(t, '[1,"future"]')
  const store = h.open()
  store.get()
  await withFsFailure('openSync', target => target.endsWith('.tmp'), () => assert.throws(() => store.write([2])), 'ENOSPC')
  assert.equal(h.text(), '[1,"future"]')
})

test('only a missing directory proves that there is no backup', async t => {
  const h = setup(t, '[1]')
  const store = h.open()
  store.get()
  assert.equal(store.mayMissData(), false)
  await withFsFailure('readdirSync', target => target === h.directory, () => assert.equal(store.mayMissData(), true), 'EACCES')
  fs.rmSync(h.directory, { recursive: true })
  assert.equal(store.mayMissData(), false)
})

test('a symlink is refused, or moved aside without touching its target', { skip: SKIP_WITHOUT_FILE_SYMLINKS }, t => {
  for (const irregular of ['refuse', 'set-aside'] as const) {
    const h = setup(t, undefined, irregular)
    const target = path.join(h.directory, 'target.json')
    fs.writeFileSync(target, '[7]')
    fs.symlinkSync(target, h.file)
    const store = h.open()
    assert.deepEqual(store.get(), [])
    if (irregular === 'refuse') assert.throws(() => store.write([1]), /refused/)
    else {
      store.write([1])
      assert.deepEqual(h.backups(), ['[7]'])
    }
    assert.equal(fs.readFileSync(target, 'utf8'), '[7]')
  }
})

test('a value too large to be read back is refused and the file stays', t => {
  const h = setup(t, '[1]')
  const store = h.open()
  store.get()
  assert.throws(() => store.write(Array.from({ length: 1024 }, () => 1)), RangeError)
  assert.equal(h.text(), '[1]')
  assert.deepEqual([store.get(), h.open().get(), h.backups()], [[1], [1], []])
})
