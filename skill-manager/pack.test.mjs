/* global Buffer, process */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { unzipSync } from 'fflate'
import { packPlugin } from './pack.mjs'

const packPath = join(import.meta.dirname, 'pack.mjs')

async function tempDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'skill-manager-pack-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function writeKey(path, algorithm = 'ed25519') {
  const { privateKey } = generateKeyPairSync(algorithm)
  return writeFile(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
}

test('collects new plugin assets automatically and verifies an unsigned archive', async t => {
  const tmp = await tempDirectory(t)
  const source = join(tmp, 'plugin')
  await cp(join(import.meta.dirname, 'plugin'), source, { recursive: true })
  await mkdir(join(source, 'ui', 'assets'))
  await writeFile(join(source, 'ui', 'assets', 'copy.json'), '{"test":true}')
  await writeFile(join(source, '.DS_Store'), 'not an asset')

  const result = await packPlugin({ sourceDirectory: source, outDirectory: join(tmp, 'out') })
  const archive = await readFile(result.outputPath)
  const files = unzipSync(archive)
  assert.equal(result.signature, 'unsigned')
  assert.equal(result.fingerprint, null)
  assert.equal(result.size, archive.byteLength)
  assert.equal(Buffer.from(files['ui/assets/copy.json']).toString(), '{"test":true}')
  assert.equal(Object.hasOwn(files, '.DS_Store'), false)
  assert.equal(Object.hasOwn(files, 'signature.json'), false)
  assert.equal(result.minAppVersion, '1.15.2')
})

test('a signed ZIP uses a fixed DOS timestamp and is reproducible across timezones', async t => {
  const tmp = await tempDirectory(t)
  const keyPath = join(tmp, 'ephemeral-key.pem')
  await writeKey(keyPath)
  function packIn(tz) {
    const out = join(tmp, tz.replace('/', '-'))
    const text = execFileSync(process.execPath,
      ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', packPath, '--key', keyPath, '--out', out],
      { encoding: 'utf8', env: { ...process.env, TZ: tz } })
    return JSON.parse(text)
  }

  const first = packIn('UTC')
  const bytes = await readFile(first.outputPath)
  assert.equal(bytes.readUInt32LE(0), 0x04034b50)
  assert.equal(bytes.readUInt16LE(10), 12 << 11)
  assert.equal(bytes.readUInt16LE(12), (20 << 9) | (1 << 5) | 1)
  await utimes(first.outputPath, new Date(2020, 0, 1), new Date(2020, 0, 1))
  const otherZone = packIn('Asia/Taipei')
  const again = packIn('UTC')
  for (const result of [first, otherZone, again]) {
    assert.equal(result.signature, 'valid')
    assert.match(result.fingerprint, /^[a-f0-9]{16}$/)
    assert.equal(result.fingerprint, first.fingerprint)
    assert.equal(result.sha256, first.sha256)
    assert.deepEqual(await readFile(result.outputPath), bytes)
  }
  const signature = JSON.parse(Buffer.from(unzipSync(bytes)['signature.json']).toString())
  assert.deepEqual(Object.keys(signature), ['alg', 'publicKey', 'signature'])
  assert.equal(signature.alg, 'ed25519')
})

test('host rejects a missing panel entry before an existing archive can be replaced', async t => {
  const tmp = await tempDirectory(t)
  const sourceDirectory = join(tmp, 'plugin')
  const outDirectory = join(tmp, 'out')
  await cp(join(import.meta.dirname, 'plugin'), sourceDirectory, { recursive: true })
  const { outputPath } = await packPlugin({ sourceDirectory, outDirectory })
  const existing = await readFile(outputPath)
  await rm(join(sourceDirectory, 'ui', 'index.html'))
  await assert.rejects(packPlugin({ sourceDirectory, outDirectory }), /missing_panel_entry/)
  assert.deepEqual(await readFile(outputPath), existing)
})

test('refuses embedded keys, unsupported signing keys and preexisting signature files', async t => {
  const tmp = await tempDirectory(t)
  const sourceDirectory = join(tmp, 'plugin')
  const outDirectory = join(tmp, 'out')
  await cp(join(import.meta.dirname, 'plugin'), sourceDirectory, { recursive: true })
  const insideKey = join(sourceDirectory, '.secret.pem')
  const otherKey = join(tmp, 'x25519.pem')
  await writeKey(insideKey)
  await writeKey(otherKey, 'x25519')
  await assert.rejects(packPlugin({ sourceDirectory, outDirectory, keyPath: insideKey }), /outside the plugin source/)
  await assert.rejects(packPlugin({ sourceDirectory, outDirectory, keyPath: otherKey }), /Ed25519/)
  await writeFile(join(sourceDirectory, 'signature.json'), '{}')
  await assert.rejects(packPlugin({ sourceDirectory, outDirectory }), /reserved for the packer/)
})
