// 打包並簽署 port-manager/plugin，再用 App 自己的簽章驗證與安裝檢查確認成品。
// 用法（在 repo 根目錄）：
//   node --experimental-strip-types port-manager/scripts/pack-plugin.mts [--key <私鑰.pem>] [--out <目錄>]
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { zipSync, type Zippable } from 'fflate'
import {
  PLUGIN_SIGNATURE_FILENAME,
  createPluginSignaturePayload,
  pluginPublicKeyFingerprint,
  verifyPluginSignature,
} from '../../electron/plugin-signature.ts'
import { PluginRegistry } from '../../electron/plugin-registry.ts'

export const PLUGIN_ID = 'local-port-manager'
const managerRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const DEFAULT_SOURCE = path.join(managerRoot, 'plugin')
export const DEFAULT_OUT = path.join(managerRoot, 'release')
export const DEFAULT_KEY = path.join(os.homedir(), '.config/agent-pets/plugin-signing/local-port-manager-ed25519-private.pem')
// fflate 以本地時間寫入 zip 時間，所以用本地時間建構；相同內容在任何時區都產生相同位元組，已發布版本的 SHA-256 才能重現。
const ZIP_MTIME = () => new Date(2026, 11, 11, 8, 0, 0)

export interface PackResult {
  outputPath: string
  version: string
  apiVersion: string
  sha256: string
  size: number
  fingerprint: string
  files: string[]
}

function collect(directory: string, files: Map<string, Uint8Array>, relativeDirectory = ''): void {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
    const absolutePath = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) throw new Error(`Plugin contains a symlink: ${relativePath}`)
    if (entry.isDirectory()) collect(absolutePath, files, relativePath)
    else if (entry.isFile()) files.set(relativePath, new Uint8Array(fs.readFileSync(absolutePath)))
  }
}

const byPath = ([left]: [string, unknown], [right]: [string, unknown]) => left < right ? -1 : left > right ? 1 : 0

export function packPlugin({ sourceDirectory = DEFAULT_SOURCE, keyPath = DEFAULT_KEY, outDirectory = DEFAULT_OUT } = {}): PackResult {
  if (!fs.existsSync(keyPath)) throw new Error(`Signing key not found: ${keyPath}`)
  const files = new Map<string, Uint8Array>()
  collect(sourceDirectory, files)
  if (files.has(PLUGIN_SIGNATURE_FILENAME)) throw new Error(`Remove ${PLUGIN_SIGNATURE_FILENAME}; it is generated while packing`)

  const manifest = JSON.parse(Buffer.from(files.get('plugin.json') ?? []).toString('utf8')) as { id?: string; version?: string; apiVersion?: string }
  if (manifest.id !== PLUGIN_ID || !manifest.version || !manifest.apiVersion) throw new Error(`plugin.json must declare id ${PLUGIN_ID} and a version`)

  const privateKey = createPrivateKey(fs.readFileSync(keyPath))
  const rawPublicKey = new Uint8Array(createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32))
  const payload = createPluginSignaturePayload(files)
  if (!payload) throw new Error('The plugin files cannot be signed (unsafe path or too many files)')
  files.set(PLUGIN_SIGNATURE_FILENAME, new Uint8Array(Buffer.from(JSON.stringify({
    alg: 'ed25519',
    publicKey: Buffer.from(rawPublicKey).toString('base64'),
    signature: sign(null, payload, privateKey).toString('base64'),
  }), 'utf8')))

  const signature = verifyPluginSignature(files)
  if (signature.status !== 'valid') throw new Error(`Signature check failed: ${signature.status}`)

  const mtime = ZIP_MTIME()
  const sorted = [...files.entries()].sort(byPath)
  const entries: Zippable = Object.fromEntries(sorted.map(([filePath, bytes]) => [filePath, [bytes, { mtime }]]))
  const archive = zipSync(entries, { level: 9 })

  const registryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-port-manager-pack-'))
  try {
    const plan = new PluginRegistry(registryDirectory).planInstall(archive)
    if (!plan.ok) throw new Error(`Install plan rejected the package: ${plan.error}`)
  } finally {
    fs.rmSync(registryDirectory, { recursive: true, force: true })
  }

  fs.mkdirSync(outDirectory, { recursive: true })
  const outputPath = path.join(outDirectory, `${PLUGIN_ID}-${manifest.version}.agentpet-plugin`)
  fs.writeFileSync(outputPath, archive)
  return {
    outputPath,
    version: manifest.version,
    apiVersion: manifest.apiVersion,
    sha256: createHash('sha256').update(archive).digest('hex'),
    size: archive.byteLength,
    fingerprint: pluginPublicKeyFingerprint(rawPublicKey) ?? '',
    files: sorted.map(([filePath]) => filePath),
  }
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  return index >= 0 && process.argv[index + 1] ? path.resolve(process.argv[index + 1]!) : undefined
}

if (import.meta.main) {
  const result = packPlugin({ keyPath: option('--key') ?? DEFAULT_KEY, outDirectory: option('--out') ?? DEFAULT_OUT })
  process.stdout.write(`${result.outputPath}
fingerprint ${result.fingerprint}
${JSON.stringify({
  version: result.version,
  apiVersion: result.apiVersion,
  url: `https://raw.githubusercontent.com/Ponpon55837/agent-pets-plugins/main/packages/${PLUGIN_ID}-${result.version}.agentpet-plugin`,
  sha256: result.sha256,
  size: result.size,
  publishedAt: new Date().toISOString(),
}, null, 2)}
`)
}
