import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mergeEntries, scanFile, scanFolder, summaryOf, validCatalog } from './plugin/ui/catalog.js'

function file(path, text) {
  const bytes = Buffer.from(text)
  return { name: path.split('/').at(-1), webkitRelativePath: path, size: bytes.length, arrayBuffer: async () => bytes }
}

test('lists direct skills without opening attachments, nested skills or hidden folders', async () => {
  const skip = path => ({ ...file(path, 'not a skill'), arrayBuffer: () => assert.fail('unexpected read') })
  const scan = await scanFolder([
    file('skills/demo/SKILL.md', '---\r\nname: "範例"\r\ndescription: >-\r\n  a long\r\n  description\r\n---\r\nsecret'),
    skip('skills/.system/SKILL.md'), skip('skills/demo/docs/SKILL.md'), skip('skills/flat.md'), skip('skills/demo/setup.sh'),
  ])
  assert.equal(scan.skipped, 0)
  assert.equal(scan.unsupported, 2)
  assert.deepEqual(summaryOf(scan.entries), [{ name: '範例', folder: 'demo', description: 'a long description', importKind: 'root' }])
})

test('root refresh replaces its entries and keeps individually loaded folders and files after restoring storage', async () => {
  const initial = await scanFolder([file('skills/a/SKILL.md', 'text'), file('skills/b/SKILL.md', 'text')])
  const release = await scanFolder([file('release/SKILL.md', 'text')])
  const linked = await scanFile(file('SKILL.md', '---\nname: linked\n---\nbody'))
  const saved = summaryOf(mergeEntries(mergeEntries(initial.entries, release), linked))
  const restored = JSON.parse(JSON.stringify(saved))
  assert.equal(validCatalog(restored), true)
  assert.equal(validCatalog([null]), false)
  assert.equal(validCatalog([{ ...saved[0], importKind: 'invalid' }]), false)

  const refresh = await scanFolder([
    file('skills/a/SKILL.md', '---\nname: new a\n---\nbody'),
  ])
  assert.deepEqual(mergeEntries(restored, refresh).map(entry => entry.name), ['release', 'linked', 'new a'])
})

test('a root refresh replaces a matching individual folder with fresh metadata and a file handle', async () => {
  const root = await scanFolder([file('skills/a/SKILL.md', 'text'), file('skills/b/SKILL.md', 'text')])
  const one = await scanFolder([file('a/sub/SKILL.md', 'ignore'), file('a/SKILL.md', '---\nname: renamed\ndescription: Old A\n---\nbody')])
  assert.equal(one.unsupported, 1)
  const updated = mergeEntries(root.entries, one)
  assert.deepEqual(updated.map(entry => entry.name), ['b', 'renamed'])

  const restored = summaryOf(updated)
  const freshA = file('skills/a/SKILL.md', '---\nname: a\ndescription: New A\n---\nnew body')
  const freshB = file('skills/b/SKILL.md', '---\nname: b\ndescription: New B\n---\nnew body')
  const refresh = await scanFolder([freshA, freshB])
  const refreshed = mergeEntries(restored, refresh)
  assert.deepEqual(refreshed.map(({ name, description }) => [name, description]), [['a', 'New A'], ['b', 'New B']])
  assert.equal(refreshed[0].file, freshA)
  assert.equal(refreshed[0].importKind, 'individual')
  assert.equal(refreshed[1].importKind, 'root')

  const failedA = { ...freshA, arrayBuffer: async () => { throw new Error('EACCES') } }
  const partial = mergeEntries(restored, await scanFolder([failedA, freshB]))
  assert.deepEqual(partial.map(({ description }) => description), ['Old A', 'New B'])
})

test('a second root refresh keeps a previously matched individual skill even when it is now nested', async () => {
  const individual = await scanFolder([file('a/SKILL.md', '---\ndescription: Individual A\n---\nbody')])
  const first = await scanFolder([
    file('skills/a/SKILL.md', '---\ndescription: Updated A\n---\nbody'),
    file('skills/b/SKILL.md', 'text'),
    file('skills/stale/SKILL.md', 'text'),
  ])
  const restored = summaryOf(mergeEntries(individual.entries, first))
  const second = await scanFolder([
    file('skills/group/a/SKILL.md', 'text'),
    file('skills/b/SKILL.md', '---\ndescription: Updated B\n---\nbody'),
  ])
  assert.equal(second.unsupported, 1)
  assert.equal(second.skipped, 0)
  assert.deepEqual(summaryOf(mergeEntries(restored, second)), [
    { name: 'a', folder: 'a', description: 'Updated A', importKind: 'individual' },
    { name: 'b', folder: 'b', description: 'Updated B', importKind: 'root' },
  ])
})

test('legacy entries without provenance are preserved unless refreshed by the selected folder', async () => {
  const legacy = ['a', 'release', 'linked'].map(name => ({ name, description: '', folder: name === 'linked' ? '' : name }))
  assert.equal(validCatalog(legacy), true)
  const scan = await scanFolder([file('skills/a/SKILL.md', 'text')])
  const updated = mergeEntries(legacy, scan)
  assert.deepEqual(summaryOf(updated.slice(0, 2)), legacy.slice(1))
  assert.equal(updated[2].importKind, 'root')
})

test('directly selected hidden skill folders accept normal Markdown attachments', async () => {
  const attachment = { ...file('.system/README.md', 'readme'), arrayBuffer: () => assert.fail('unexpected read') }
  const scan = await scanFolder([attachment, file('.system/SKILL.md', 'text')])
  assert.equal(scan.single, true)
  assert.equal(scan.unsupported, 0)
  assert.equal(scan.entries[0].name, '.system')
  assert.equal(scan.entries[0].importKind, 'individual')
})

test('a partial source refresh updates readable skills and keeps unrefreshed records', async () => {
  const initial = await scanFolder([
    file('skills/a/SKILL.md', '---\nname: Before\n---\nbody'),
    file('skills/b/SKILL.md', 'text'), file('skills/c/SKILL.md', 'text'),
  ])
  const unreadable = { ...file('skills/b/SKILL.md', 'text'), arrayBuffer: async () => { throw new Error('EACCES') } }
  const refreshed = await scanFolder([file('skills/a/SKILL.md', '---\nname: After\n---\nbody'), unreadable])
  assert.equal(refreshed.skipped, 1)
  assert.deepEqual(mergeEntries(initial.entries, refreshed).map(e => e.name).sort(), ['After', 'b', 'c'])
  const complete = await scanFolder([file('skills/a/SKILL.md', '---\nname: After\n---\nbody')])
  assert.deepEqual(mergeEntries(initial.entries, complete).map(e => e.name), ['After'])
})

test('reads quoted or spaced header keys, escaped text and YAML line comments', async () => {
  const quoted = await scanFile(file('SKILL.md', String.raw`---
"name" : "tool \"docs\" \u2728" # comment
'description': 'It''s a #literal' # comment
---
body`))
  assert.deepEqual(summaryOf(quoted.entries), [{ folder: '', name: 'tool "docs" ✨', description: "It's a #literal", importKind: 'individual' }])

  const plain = await scanFile(file('SKILL.md', `\uFEFF---\nname : sample # comment\ndescription: >- # block\n  Includes https://example.test/path#anchor\n  and retains # inside a block.\n...\nbody`))
  assert.deepEqual(summaryOf(plain.entries), [{
    folder: '', name: 'sample', description: 'Includes https://example.test/path#anchor and retains # inside a block.', importKind: 'individual',
  }])
})

test('decodes YAML-specific escapes before clearing controls and zero-width spaces', async () => {
  const scan = await scanFile(file('SKILL.md', String.raw`---
name: "ze\u200Bro\0\x7f"
description: "\x41\N\U0001F680\_\x42\u2067\u2069\uFEFF\a"
---
body`))
  assert.equal(scan.entries[0].name, 'zero')
  assert.equal(scan.entries[0].description, 'A 🚀 B')
  const invalid = await scanFile(file('SKILL.md', String.raw`---
name: test
description: "bad \U00110000"
---`))
  assert.equal(invalid.entries[0].description, '')
})

test('removes bidi controls and truncates without splitting an emoji grapheme', async () => {
  const prefix = 'x'.repeat(127)
  const scan = await scanFile(file('SKILL.md', `---\nname: ${prefix}\u202E👩‍💻\ndescription: Hello\u2067 world\u2069\n---\nbody`))
  assert.equal(scan.entries[0].name, prefix)
  assert.equal(scan.entries[0].description, 'Hello world')
})

test('limits metadata to the first 16 KiB and handles long runs of spaces within the limit', async () => {
  const spaced = await scanFile(file('SKILL.md', `---\nname: one${' '.repeat(12_000)}two # comment\n---\nbody`))
  assert.equal(spaced.entries[0].name, 'one two')
  const exact = `---\nname: test\n#${' '.repeat(16 * 1024 - 20)}\n---`
  assert.equal(Buffer.byteLength(exact), 16 * 1024)
  assert.equal((await scanFile(file('SKILL.md', exact))).entries[0].name, 'test')
  await assert.rejects(scanFile(file('SKILL.md', exact + 'x')), /missingName/)
  for (const header of [' '.repeat(160_000), '漢'.repeat(6_000)]) {
    const text = `---\nname: one${header}two # comment\n---\nbody`
    await assert.rejects(scanFile(file('SKILL.md', text)), /missingName/)
    const scan = await scanFolder([file('demo/SKILL.md', text)])
    assert.equal(scan.entries[0].name, 'demo')
  }
})

test('empty or invalid input cannot wipe an existing catalog', async () => {
  const empty = await scanFolder([file('skills/README.md', 'text')])
  assert.throws(() => mergeEntries([{ folder: 'original' }], empty), /emptyFolder/)
  const invalid = await scanFolder([
    file('skills/large/SKILL.md', 'x'.repeat(256 * 1024 + 1)),
    file('skills/blank/SKILL.md', '   '), file('skills/binary/SKILL.md', '\0'),
    file('skills/bad/SKILL.md', Buffer.from([255])),
  ])
  assert.equal(invalid.skipped, 4)
  assert.throws(() => mergeEntries([], invalid), /unreadable/)
})

test('does not save body, file handles, or absolute paths', async () => {
  const scan = await scanFolder([file('skills/normal/SKILL.md', '---\ndescription: "<script>"\n---\nprivate notes')])
  assert.deepEqual(summaryOf(scan.entries), [{ name: 'normal', description: '<script>', folder: 'normal', importKind: 'root' }])
})

test('rejects oversized catalogs before reading files', async () => {
  const many = Array.from({ length: 513 }, (_, i) => file(`skills/${i}/SKILL.md`, 'x'))
  await assert.rejects(scanFolder(many), /limit/)
})

test('standalone files use the declared name and do not invent folder paths', async () => {
  const single = name => scanFile(file('SKILL.md', '---\nname: ' + name + '\n---\ntext'))
  const first = mergeEntries([], await single('first'))
  const both = mergeEntries(first, await single('second'))
  const again = mergeEntries(both, await single('first'))
  assert.deepEqual(again.map(item => [item.folder, item.name]), [['', 'second'], ['', 'first']])
  await assert.rejects(scanFile(file('README.md', 'text')), /filename/)
  await assert.rejects(scanFile(file('SKILL.md', 'text')), /missingName/)
})
