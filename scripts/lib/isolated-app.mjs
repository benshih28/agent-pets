// 驅動 e2e-isolated-electron.mjs 的腳本共用：空閒埠、隔離 root、啟動、等待、結束程序樹與清理。
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { constants, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export const ROOT_PREFIX = 'agent-pets-e2e-'
const HOST = '127.0.0.1'
const LAUNCHER = join(import.meta.dirname, '..', 'e2e-isolated-electron.mjs')

export const sleep = ms => new Promise(done => setTimeout(done, ms))

export function freePort() {
  return new Promise((done, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, HOST, () => {
      const { port } = server.address()
      server.close(() => done(port))
    })
  })
}

export const isPortFree = port => new Promise(done => {
  const server = createServer()
  server.once('error', () => done(false))
  server.listen(port, HOST, () => server.close(() => done(true)))
})

export async function findBusyPort(ports) {
  for (const port of ports) {
    if (!(await isPortFree(port))) return port
  }
  return null
}

// 只認系統暫存目錄下、由這組腳本命名的目錄，避免把使用者的資料夾當成測試 HOME 或刪掉它。
export function isIsolatedRoot(dir) {
  return basename(dir).startsWith(ROOT_PREFIX) && existsSync(dir) && realpathSync(dirname(dir)) === realpathSync(tmpdir())
}

const TIMED_OUT = Symbol('timed out')
function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise(done => { timer = setTimeout(() => done(TIMED_OUT), Math.max(ms, 0)) })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

const isRunning = child => child.exitCode === null && child.signalCode === null

export function startLauncher(args, { launcher = LAUNCHER, cwd } = {}) {
  // POSIX 上自成行程群組，launcher、Electron 與其輔助程序才能一次結束；代價是終端機的 SIGINT 不會傳進來，呼叫端要用 guard()。
  const child = spawn(process.execPath, [launcher, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
  const exited = new Promise(done => child.once('exit', (code, signal) => done({ code, signal })))
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk })
  let appPid = null
  let killed = false

  const info = () => {
    const line = log.split('\n').slice(0, -1).find(text => text.startsWith('{"root"'))
    return line ? JSON.parse(line) : null
  }

  async function waitFor(description, probe, { timeoutMs = 30_000, intervalMs = 100 } = {}) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const value = await withTimeout(Promise.resolve().then(probe), deadline - Date.now())
      if (value === TIMED_OUT) throw new Error(`timed out waiting for ${description}`)
      if (value) return value
      if (!isRunning(child)) throw new Error(`app exited early (code ${child.exitCode}) while waiting for ${description}`)
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`)
      await sleep(intervalMs)
    }
  }

  return {
    child,
    exited,
    get log() { return log },
    get appPid() { return appPid },
    logTail: lines => log.split('\n').slice(-lines).join('\n'),
    waitFor,
    async ready(options) {
      const started = await waitFor('launcher info', info, options)
      appPid = started.pid
      await waitFor('AGENT_PETS_E2E_READY', () => log.includes('AGENT_PETS_E2E_READY'), options)
      if (log.includes('AGENT_PETS_E2E_ABORT')) throw new Error('isolation check aborted the app')
      return started
    },
    kill() {
      if (killed || !child.pid) return
      killed = true
      if (process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL') } catch {}
        return
      }
      // Windows 沒有行程群組：launcher 還在就整棵樹結束；它異常結束時才退回 app 自己的 pid。
      const pid = isRunning(child) ? child.pid : child.exitCode === 0 ? null : appPid ?? info()?.pid
      if (pid) spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore' })
    },
  }
}

// root 在任何程序啟動前就由呼叫端建立並持有，所以不管啟動到哪一步失敗都清得掉。
export function createIsolatedApp(options) {
  const root = mkdtempSync(join(tmpdir(), ROOT_PREFIX))
  let run = null
  return {
    root,
    start(args) {
      run = startLauncher(['--root', root, ...args], options)
      return run
    },
    // 目錄被剛結束的 Electron 短暫佔用時重試。
    close() {
      run?.kill()
      if (isIsolatedRoot(root)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    },
  }
}

// 讓 cleanup 在訊號、看門狗與任何結束路徑都會執行；cleanup 必須同步且可重複呼叫。回傳值用來解除看門狗。
export function guard(cleanup, { watchdogMs, onWatchdog } = {}) {
  const exit = code => {
    try { cleanup() } catch (error) { console.error(`cleanup failed: ${error.message}`) }
    process.exit(code)
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => exit(128 + constants.signals[signal]))
  process.on('exit', () => {
    try { cleanup() } catch (error) { console.error(`cleanup failed: ${error.message}`) }
  })
  const watchdog = watchdogMs ? setTimeout(() => { onWatchdog?.(); exit(1) }, watchdogMs) : undefined
  return () => clearTimeout(watchdog)
}
