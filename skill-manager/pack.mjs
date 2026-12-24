/* global Buffer, console */
import { randomUUID, createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { unzipSync, zipSync } from 'fflate'
import { PLUGIN_ARCHIVE_MAX_BYTES, PLUGIN_ARCHIVE_MAX_FILES, PluginRegistry } from '../electron/plugin-registry.ts'
import { createPluginSignaturePayload, PLUGIN_SIGNATURE_FILENAME, pluginPublicKeyFingerprint } from '../electron/plugin-signature.ts'
import { writeFileAtomic } from '../electron/storage/atomic-file-write.ts'
import { readRegularBytes } from '../electron/storage/regular-bytes.ts'

const pluginId = 'skill-manager'
const source = join(import.meta.dirname, 'plugin')
const release = join(import.meta.dirname, 'release', 'host-api')
const keyMaxBytes = 16 * 1024
const sortByPath = ([left], [right]) => left < right ? -1 : left > right ? 1 : 0

function within(directory, path) {
  const suffix = relative(directory, path)
  return suffix === '' || (suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix))
}

async function collectFiles(root, signed) {
  const files = new Map()
  let remaining = PLUGIN_ARCHIVE_MAX_BYTES
  const fileLimit = PLUGIN_ARCHIVE_MAX_FILES - Number(signed)

  async function collect(directory, prefix = '') {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      if (item.name.startsWith('.')) continue
      const path = prefix + item.name
      const absolute = join(directory, item.name)
      if (item.isSymbolicLink()) throw new Error(`Plugin contains a symbolic link: ${path}`)
      if (item.isDirectory()) {
        await collect(absolute, path + '/')
        continue
      }
      if (!item.isFile()) throw new Error(`Plugin entry is not a regular file: ${path}`)
      if (path.toLowerCase() === PLUGIN_SIGNATURE_FILENAME) throw new Error(`${PLUGIN_SIGNATURE_FILENAME} is reserved for the packer`)
      if (files.size >= fileLimit) throw new Error('Plugin has too many files for the host archive limit')
      const result = await readRegularBytes(absolute, remaining)
      if (result.status !== 'ok') throw new Error(`Cannot package ${path}: ${result.status}`)
      remaining -= result.bytes.byteLength
      files.set(path, result.bytes)
    }
  }

  await collect(root)
  return files
}

async function appendSignature(files, keyPath, root) {
  const actualPath = await realpath(keyPath)
  if (within(root, actualPath)) throw new Error('Keep the signing key outside the plugin source directory')
  const key = await readRegularBytes(actualPath, keyMaxBytes)
  if (key.status !== 'ok') throw new Error('Cannot read the signing key as a regular PEM file')
  const privateKey = createPrivateKey(Buffer.from(key.bytes))
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('An Ed25519 private key is required')

  const rawPublicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32)
  const payload = createPluginSignaturePayload(files)
  if (!payload) throw new Error('The host rejected the signature payload')
  const signature = sign(null, payload, privateKey)
  files.set(PLUGIN_SIGNATURE_FILENAME, Buffer.from(JSON.stringify({
    alg: 'ed25519',
    publicKey: rawPublicKey.toString('base64'),
    signature: signature.toString('base64'),
  })))
  return pluginPublicKeyFingerprint(rawPublicKey)
}

async function checkArchive(archive, files, fingerprint) {
  const data = await mkdtemp(join(tmpdir(), 'skill-manager-pack-'))
  try {
    const plan = new PluginRegistry(data).planInstall(archive)
    if (!plan.ok) throw new Error(`Host rejected the package: ${plan.error}`)
    if (plan.value.kind !== 'new' || plan.value.pluginId !== pluginId || !plan.value.version) {
      throw new Error(`plugin.json must identify an installable ${pluginId} plugin`)
    }
    const expected = fingerprint ? 'valid' : 'unsigned'
    if (plan.value.signatureStatus !== expected || (fingerprint && plan.value.signatureFingerprint !== fingerprint)) {
      throw new Error('The finished archive did not pass the expected host signature check')
    }

    const actual = unzipSync(archive)
    if (Object.keys(actual).length !== files.size || [...files].some(([path, bytes]) =>
      !Object.hasOwn(actual, path) || !Buffer.from(bytes).equals(actual[path]))) {
      throw new Error('The finished archive does not match the source file bytes')
    }
    return plan.value.version
  } finally {
    await rm(data, { recursive: true, force: true })
  }
}

export async function packPlugin({
  sourceDirectory = source,
  keyPath,
  outDirectory = keyPath ? join(release, 'signed') : release,
} = {}) {
  if (keyPath === '') throw new Error('Signing key path cannot be empty')
  if (!(await lstat(sourceDirectory)).isDirectory()) throw new Error('Plugin source must be a real directory')
  const root = await realpath(sourceDirectory)
  if (within(resolve(sourceDirectory), resolve(outDirectory)) || within(root, resolve(outDirectory))) {
    throw new Error('Output directory must be outside plugin source')
  }

  const files = await collectFiles(root, Boolean(keyPath))
  const fingerprint = keyPath ? await appendSignature(files, keyPath, root) : null
  // fflate 寫入的是本地 DOS 時間欄位。固定日曆值才能在不同時區產生相同 ZIP。
  const mtime = new Date(2000, 0, 1, 12, 0, 0)
  const entries = [...files].sort(sortByPath)
  const archive = zipSync(Object.fromEntries(entries.map(([path, bytes]) => [path, [bytes, { mtime }]])), { level: 9 })
  const version = await checkArchive(archive, files, fingerprint)
  const manifest = JSON.parse(Buffer.from(files.get('plugin.json')).toString('utf8'))

  await mkdir(outDirectory, { recursive: true })
  const outputRoot = await realpath(outDirectory)
  if (within(root, outputRoot)) throw new Error('Output directory resolves inside plugin source')
  const outputPath = join(outputRoot, `${pluginId}-${version}.agentpet-plugin`)
  await writeFileAtomic(outputPath, archive, {
    temporaryPath: join(outputRoot, `.skill-manager-${randomUUID()}.tmp`),
  })
  return {
    outputPath,
    version,
    apiVersion: manifest.apiVersion,
    minAppVersion: '1.15.2',
    sha256: createHash('sha256').update(archive).digest('hex'),
    size: archive.byteLength,
    signature: fingerprint ? 'valid' : 'unsigned',
    fingerprint,
    files: entries.map(([path]) => path),
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { key: { type: 'string' }, out: { type: 'string' } },
  })
  const result = await packPlugin({ keyPath: values.key, outDirectory: values.out })
  console.log(JSON.stringify(result, null, 2))
}
