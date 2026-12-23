#!/usr/bin/env node
// 用真正的 safeStorage 驗證插件密鑰：寫入 → 重啟 → 讀回，且磁碟上沒有明文。只用假的密鑰字串。
// macOS 會暫時換掉使用者的預設 keychain，所以只允許在 CI 上執行。
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guard, requireDisposableMachine, ROOT_PREFIX } from './lib/isolated-app.mjs'

const RUN_TIMEOUT_MS = 90_000
const APP_NAME = 'agent-pets-keychain-check'
const SECRET = `ci-fake-secret-${randomBytes(16).toString('hex')}`
const electronBinary = createRequire(import.meta.url)('electron')
const root = mkdtempSync(join(tmpdir(), ROOT_PREFIX))
const userData = join(root, 'ud')
let restoreKeychain = () => {}

function fail(message) {
  throw new Error(message)
}

const ok = message => console.log(`KEYCHAIN OK: ${message}`)

function security(...args) {
  const result = spawnSync('/usr/bin/security', args, { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' })
  if (result.status !== 0) fail(`security ${args[0]} failed: ${result.stderr || result.error?.message}`)
  return result.stdout
}

const quotedPaths = output => [...output.matchAll(/"([^"]+)"/g)].map(match => match[1])

function useTemporaryKeychain() {
  requireDisposableMachine('this replaces the default keychain')
  const keychain = join(root, 'ci.keychain-db')
  const password = randomBytes(16).toString('hex')
  const previousDefault = quotedPaths(security('default-keychain', '-d', 'user'))[0]
  const previousList = quotedPaths(security('list-keychains', '-d', 'user'))
  security('create-keychain', '-p', password, keychain)
  let restored = false
  restoreKeychain = () => {
    if (restored) return
    restored = true
    if (previousDefault) security('default-keychain', '-d', 'user', '-s', previousDefault)
    security('list-keychains', '-d', 'user', '-s', ...previousList)
    security('delete-keychain', keychain)
    ok(`restored the default keychain (${previousDefault}) and deleted the temporary one`)
  }
  security('set-keychain-settings', keychain)
  security('unlock-keychain', '-p', password, keychain)
  security('list-keychains', '-d', 'user', '-s', keychain)
  security('default-keychain', '-d', 'user', '-s', keychain)
  return keychain
}

function launch(phase) {
  const main = join(import.meta.dirname, 'ci-keychain-check.main.mjs')
  const result = spawnSync(electronBinary, [main, phase, userData, SECRET], { encoding: 'utf8', timeout: RUN_TIMEOUT_MS, killSignal: 'SIGKILL' })
  const line = result.stdout?.split(/\r?\n/).find(text => text.startsWith('KEYCHAIN_RESULT '))
  if (result.status !== 0 || !line) fail(`${phase} run failed (${result.status ?? result.error?.message ?? result.signal}):\n${result.stdout}\n${result.stderr}`)
  const parsed = JSON.parse(line.slice('KEYCHAIN_RESULT '.length))
  console.log(`KEYCHAIN ${phase}: ${JSON.stringify(parsed)}`)
  return parsed
}

function assertNoPlaintext() {
  const needles = [Buffer.from(SECRET), Buffer.from(SECRET, 'utf16le'), Buffer.from(Buffer.from(SECRET).toString('base64'))]
  let scanned = 0
  for (const entry of readdirSync(userData, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = join(entry.parentPath, entry.name)
    let bytes
    // Chromium 剛結束時少數檔案仍可能被鎖住；密鑰檔下面另外要求一定讀得到。
    try { bytes = readFileSync(file) } catch { continue }
    scanned += 1
    if (needles.some(needle => bytes.includes(needle))) fail(`plaintext secret found in ${file}`)
  }
  ok(`no plaintext (utf8, utf16le, base64) in ${scanned} files under userData`)
}

const secretsFile = () => readdirSync(userData, { recursive: true }).map(String).find(name => name.endsWith('secrets.json'))

function roundTrip(afterWrite) {
  const written = launch('write')
  if (!written.available || written.error) fail(`safeStorage could not store the secret: ${JSON.stringify(written)}`)
  const file = secretsFile()
  if (!file || !readFileSync(join(userData, file), 'utf8').includes('apiKey')) fail('secrets.json was not written')
  ok(`stored in ${file}`)
  assertNoPlaintext()
  afterWrite?.()
  const read = launch('read')
  if (read.error || !read.matches) fail(`the restarted app could not read the secret back: ${JSON.stringify(read)}`)
  ok('the restarted app read the same secret back')
}

const PLATFORM_CHECKS = {
  darwin() {
    const keychain = useTemporaryKeychain()
    roundTrip(() => {
      // 只列屬性，不含金鑰內容；用來證明金鑰真的進了這個 keychain。
      const items = security('dump-keychain', keychain).split('\n').filter(text => text.includes('"svce"'))
      if (!items.some(text => text.includes(APP_NAME))) fail(`no ${APP_NAME} item in the temporary keychain: ${items.join(' ')}`)
      ok(`temporary keychain holds the key item: ${items.map(text => text.trim()).join(' ')}`)
    })
  },
  win32() {
    roundTrip(() => {
      const state = JSON.parse(readFileSync(join(userData, 'Local State'), 'utf8'))
      const prefix = Buffer.from(state.os_crypt?.encrypted_key ?? '', 'base64').subarray(0, 5).toString('latin1')
      if (prefix !== 'DPAPI') fail(`Local State key is not DPAPI-wrapped (prefix "${prefix}")`)
      ok('the encryption key in Local State is DPAPI-wrapped')
    })
  },
  // 沒有 keyring 時 Chromium 用寫死的金鑰（basic_text），app 應回報不可用且什麼都不寫。
  linux() {
    const written = launch('write')
    if (written.backend !== 'basic_text') {
      console.log(`KEYCHAIN: this machine selected the "${written.backend}" backend; running the round trip instead`)
      rmSync(userData, { recursive: true, force: true })
      roundTrip()
      return
    }
    if (written.available || written.error !== 'secret_unavailable') fail(`basic_text must be refused: ${JSON.stringify(written)}`)
    if (existsSync(userData) && secretsFile()) fail('secrets.json was written although encryption is unavailable')
    assertNoPlaintext()
    ok('basic_text backend is reported unavailable, set() throws secret_unavailable and nothing is written')
  },
}

const close = () => {
  try { restoreKeychain() } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  }
}
// 每個步驟都是同步的子程序，各有自己的逾時；計時器在這裡不會觸發。
const disarm = guard(close)

try {
  console.log(`KEYCHAIN: ${process.platform}/${process.arch}`)
  if (!Object.hasOwn(PLATFORM_CHECKS, process.platform)) fail('unsupported platform')
  PLATFORM_CHECKS[process.platform]()
} catch (error) {
  process.exitCode = 1
  console.error(`KEYCHAIN FAIL: ${error.message}`)
} finally {
  disarm()
  close()
}
