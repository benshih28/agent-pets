#!/usr/bin/env node
// issue #57 可在 CI 重現的連接埠情境，一律經過插件實際呼叫的 PluginLocalPortsController。
// 會用 sudo、docker、systemd 與 WSL 建立環境，只在用完即丟的 CI runner 上跑（--only 可挑情境）。
import { execFile, spawn, spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { freePort, guard, requireDisposableMachine, sleep } from './lib/isolated-app.mjs'

const repoRoot = resolve(import.meta.dirname, '..')
const load = file => import(pathToFileURL(join(repoRoot, file)).href)
const { PluginLocalPortsController } = await load('electron/plugin-local-ports.ts')
const { createPortInventory } = await load('electron/port-inventory.ts')
const { createProcessControl } = await load('electron/port-inventory-process-control.ts')

const PLUGIN = 'ci-ports'
const WAIT_MS = 30_000
const COMMAND_TIMEOUT_MS = 180_000
const SERVER_SCRIPT = "require('node:net').createServer().listen(Number(process.argv[1]),'127.0.0.1',()=>console.log('PID '+process.pid));setInterval(()=>{},1<<30)"
const execute = promisify(execFile)
const cleanups = []
const rows = []

async function command(file, args, options = {}) {
  const { stdout } = await execute(file, args, { timeout: COMMAND_TIMEOUT_MS, encoding: 'utf8', ...options })
  return stdout
}

const quiet = (file, args, options) => spawnSync(file, args, { timeout: 30_000, stdio: 'ignore', ...options })

function controller(processControl = createProcessControl(), confirm = async () => false) {
  return new PluginLocalPortsController({
    getContext: () => ({ enabled: true, pluginsEnabled: true, list: true, openInBrowser: false, terminate: true }),
    inventory: createPortInventory(),
    ownPids: () => [process.pid, process.ppid],
    ownPorts: () => [],
    openExternal: async () => {},
    terminate: { processControl, confirm },
  })
}

async function entriesFor(ports, port) {
  const listed = await ports.list(PLUGIN)
  if (!listed.ok) throw new Error(`ports.list failed: ${listed.error}`)
  return listed.value.entries.filter(entry => entry.port === port)
}

async function waitEntries(port, accept = found => found.length > 0) {
  const deadline = Date.now() + WAIT_MS
  for (;;) {
    const ports = controller()
    const found = await entriesFor(ports, port)
    if (accept(found) || Date.now() > deadline) return { ports, found }
    await sleep(1000)
  }
}

/** 確認框一律取消：`cancelled` 代表通過保護規則、使用者按確定就會結束它。 */
async function inspect(port, accept) {
  const { ports, found } = await waitEntries(port, accept)
  const results = []
  for (const entry of found) {
    const attempt = await ports.terminate(PLUGIN, entry.id, true)
    const verdict = attempt.ok ? attempt.value.result : attempt.error
    results.push({
      name: entry.processName, pid: entry.pid, owned: entry.ownedByCurrentUser, via: entry.via,
      offered: verdict === 'cancelled', verdict,
    })
  }
  return results
}

const describe = results => results.length === 0
  ? '清單上沒有這個 port'
  : results.map(r => `name=${r.name ?? 'null'} pid=${r.pid === null ? 'null' : '有'} owned=${r.owned} via=${r.via ?? 'null'} 結束→${r.verdict}`).join('；')

const portOnly = results => results.length === 1 && results[0].name === null && results[0].pid === null
  && results[0].owned === false && results[0].via === null && results[0].verdict === 'process_protected'

function record(scenario, expected, actual, status) {
  rows.push({ scenario, expected, actual, status })
  console.log(`SCENARIO ${status}: ${scenario}\n  預期：${expected}\n  實際：${actual}`)
}

const check = (scenario, expected, results, passed) => record(scenario, expected, describe(results), passed ? 'PASS' : 'FAIL')

function startServer(file, args) {
  const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = new Promise(done => child.once('exit', done))
  const ready = new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error(`${file} did not start listening`)), WAIT_MS)
    child.once('error', reject)
    child.once('exit', () => reject(new Error(`${file} exited before listening`)))
    child.stdout.once('data', data => { clearTimeout(timer); done(Number(/PID (\d+)/.exec(String(data))?.[1])) })
  })
  return { child, exited, ready }
}

async function ownServer() {
  const port = await freePort()
  const server = startServer(process.execPath, ['-e', SERVER_SCRIPT, String(port)])
  cleanups.push(() => server.child.kill('SIGKILL'))
  await server.ready
  return { port, server }
}

async function sudoServer() {
  const port = await freePort()
  const server = startServer('sudo', ['-n', process.execPath, '-e', SERVER_SCRIPT, String(port)])
  const pid = await server.ready
  cleanups.push(() => quiet('sudo', ['-n', 'kill', '-9', String(pid)]))
  return port
}

async function dockerScenario() {
  const script = "require('node:http').createServer((q,r)=>r.end('ok')).listen(8080,'0.0.0.0')"
  const id = (await command('docker', ['run', '-d', '-p', '8080', 'node:24-alpine', 'node', '-e', script])).trim()
  cleanups.push(() => quiet('docker', ['rm', '-f', id]))
  const mapping = (await command('docker', ['port', id, '8080/tcp'])).split('\n')[0]
  const port = Number(mapping.slice(mapping.lastIndexOf(':') + 1))
  const results = await inspect(port)
  // docker-proxy 是 root 的程序，一般使用者看不到名稱，因此標不出 via；重點是不能結束。
  check('docker 容器發佈的 port（rootful）', '只顯示 port（docker-proxy 屬於 root，via 無法判斷），不能結束', results, portOnly(results))
}

async function systemdScenario(user) {
  const unit = `agent-pets-ci-${user ? 'user' : 'system'}`
  const port = await freePort()
  const scope = user ? ['--user'] : []
  const run = (tool, args) => user ? command(tool, [...scope, ...args]) : command('sudo', ['-n', tool, ...args])
  cleanups.push(() => quiet(user ? 'systemctl' : 'sudo', [...(user ? scope : ['-n', 'systemctl']), 'stop', `${unit}.socket`, `${unit}.service`]))
  await run('systemd-run', [`--unit=${unit}`, `--socket-property=ListenStream=127.0.0.1:${port}`, '/bin/sleep', '600'])
  const before = await inspect(port)
  const label = user ? 'systemd --user 的 socket activation' : 'systemd 系統層 socket activation'
  if (!user) {
    check(`${label}（尚未啟動服務）`, '只顯示 port（socket 由 root 的 pid 1 持有），不能結束', before, portOnly(before))
    return
  }
  // 使用者的 systemd 帶有額外的 capability 時，同一個使用者也讀不到它的 /proc/<pid>/fd，名稱就會是 null。
  check(`${label}（尚未啟動服務）`, '列出 port，持有者是使用者的 systemd 或查不到，不能提供結束', before,
    before.length > 0 && before.every(result => ['systemd', null].includes(result.name) && !result.offered))
  quiet(process.execPath, ['-e', `const s=require('node:net').connect(${port},'127.0.0.1',()=>s.end());s.on('error',()=>{})`])
  await run('systemctl', ['is-active', `${unit}.service`])
  const after = await inspect(port, found => found.length > 1)
  check(`${label}（服務已啟動）`, '可結束服務本身，但不能提供結束 systemd', after,
    after.some(result => result.offered) && after.every(result => result.offered === (result.name !== 'systemd')))
}

async function enableUserSystemd() {
  const { uid, username } = userInfo()
  await command('sudo', ['-n', 'loginctl', 'enable-linger', username])
  process.env.XDG_RUNTIME_DIR = `/run/user/${uid}`
  const deadline = Date.now() + WAIT_MS
  while (quiet('systemctl', ['--user', 'show-environment']).status !== 0) {
    if (Date.now() > deadline) throw new Error('the systemd user manager did not start')
    await sleep(500)
  }
}

const WSL_DISTRO = 'agentpetsci'
const ALPINE_ROOTFS = 'https://dl-cdn.alpinelinux.org/alpine/v3.22/releases/x86_64/alpine-minirootfs-3.22.0-x86_64.tar.gz'
const WSL_SCENARIO = 'WSL 內啟動的 server'

async function wslScenario() {
  const directory = mkdtempSync(join(tmpdir(), 'agent-pets-wsl-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }))
  const rootfs = join(directory, 'rootfs.tar.gz')
  const response = await fetch(ALPINE_ROOTFS, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`rootfs download returned ${response.status}`)
  writeFileSync(rootfs, Buffer.from(await response.arrayBuffer()))
  cleanups.push(() => quiet('wsl.exe', ['--unregister', WSL_DISTRO]))
  const failures = []
  let version = null
  for (const candidate of [2, 1]) {
    try {
      await command('wsl.exe', ['--import', WSL_DISTRO, join(directory, `v${candidate}`), rootfs, '--version', String(candidate)], { encoding: 'utf16le' })
      // 匯入成功不代表能啟動（WSL2 需要巢狀虛擬化）。
      await command('wsl.exe', ['-d', WSL_DISTRO, '--', 'true'], { encoding: 'utf16le' })
      version = candidate
      break
    } catch (error) {
      failures.push(`WSL${candidate}: ${String(error.stdout || error.stderr || error.message).replace(/\0/g, '').trim().split('\n')[0]}`)
      quiet('wsl.exe', ['--unregister', WSL_DISTRO])
    }
  }
  console.log(`WSL: ${version ? `using WSL${version}` : 'unavailable'} ${failures.join(' | ')}`)
  if (!version) {
    record(WSL_SCENARIO, 'via=wsl、不能結束', `沒有驗證：${failures.join('；')}`, 'SKIP')
    return
  }
  const port = await freePort()
  const server = spawn('wsl.exe', ['-d', WSL_DISTRO, '--', 'sh', '-c', `while true; do nc -l -p ${port}; done`], { stdio: 'ignore' })
  cleanups.push(() => server.kill('SIGKILL'))
  const results = await inspect(port)
  if (version === 2) {
    check(`${WSL_SCENARIO}（WSL2 NAT）`, '由 wslrelay.exe 轉發：via=wsl、不能結束', results,
      results.length > 0 && results.every(r => r.via === 'wsl' && r.verdict === 'process_protected'))
  } else {
    // 文件只描述轉發的情況；WSL1 沒有轉發程序，這裡只記錄觀察結果。
    record(`${WSL_SCENARIO}（WSL1）`, `文件未定義（WSL2 不可用：${failures.join('；')}）`, describe(results), 'INFO')
  }
}

const SCENARIOS = {
  own: {
    platforms: ['linux', 'darwin', 'win32'],
    async run() {
      const { port } = await ownServer()
      const results = await inspect(port)
      check('自己啟動的 server（對照組）', 'owned、via=null、可以結束', results,
        results.length === 1 && results[0].owned && results[0].via === null && results[0].offered)
    },
  },
  pidfd: {
    platforms: ['linux'],
    async run() {
      const { port, server } = await ownServer()
      // 注入的 kill 只允許存活探測（訊號 0）：只要退回 kill 路徑，程序就不會結束。
      const fallbacks = []
      const processControl = createProcessControl({
        kill: (pid, signal) => {
          if (signal === 0) process.kill(pid, 0)
          else fallbacks.push(signal)
        },
      })
      const ports = controller(processControl, async () => true)
      const [entry] = await entriesFor(ports, port)
      const attempt = await ports.terminate(PLUGIN, entry.id, true)
      const verdict = attempt.ok ? attempt.value.result : attempt.error
      record(`Linux ${process.arch} 走 pidfd 結束程序`, 'terminated，且 kill 退路沒有被使用',
        `結束→${verdict}，kill 退路呼叫 ${fallbacks.length} 次`, verdict === 'terminated' && fallbacks.length === 0 ? 'PASS' : 'FAIL')
      server.child.kill('SIGKILL')
    },
  },
  sudo: {
    platforms: ['linux', 'darwin'],
    async run() {
      const port = await sudoServer()
      if (process.platform === 'linux') {
        const results = await inspect(port)
        check('sudo 啟動的 server（Linux）', '只顯示 port，不能結束', results, portOnly(results))
        return
      }
      await command('sudo', ['-n', '/usr/sbin/lsof', '-nP', `-iTCP:${port}`, '-sTCP:LISTEN'])
      const found = await entriesFor(controller(), port)
      record('sudo 啟動的 server（macOS）', '已知限制：清單看不到其他使用者的 port（root 的 lsof 確認有在監聽）',
        found.length === 0 ? '清單上沒有這個 port' : `清單上有 ${found.length} 筆`, found.length === 0 ? 'PASS' : 'FAIL')
    },
  },
  system: {
    platforms: ['win32'],
    async run() {
      const results = await inspect(135)
      check('系統服務的 port（Windows RPC 135）', '只顯示 port，不能結束', results, portOnly(results))
    },
  },
  docker: { platforms: ['linux'], changesMachine: true, run: dockerScenario },
  systemd: { platforms: ['linux'], changesMachine: true, run: () => systemdScenario(false) },
  'systemd-user': {
    platforms: ['linux'],
    changesMachine: true,
    async run() {
      await enableUserSystemd()
      await systemdScenario(true)
    },
  },
  wsl: { platforms: ['win32'], changesMachine: true, run: wslScenario },
}

const close = () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { cleanup() } catch (error) { console.warn(`cleanup failed: ${error.message}`) }
  }
}
const disarm = guard(close, { watchdogMs: 12 * 60_000, onWatchdog: () => console.error('SCENARIOS FAIL: watchdog fired') })

const onlyIndex = process.argv.indexOf('--only')
const selected = onlyIndex >= 0 ? process.argv[onlyIndex + 1].split(',') : Object.keys(SCENARIOS)

try {
  console.log(`SCENARIOS: ${process.platform}/${process.arch}`)
  for (const name of selected) {
    if (!Object.hasOwn(SCENARIOS, name)) throw new Error(`unknown scenario "${name}"`)
    if (!SCENARIOS[name].platforms.includes(process.platform)) continue
    if (SCENARIOS[name].changesMachine) requireDisposableMachine(`the ${name} scenario changes this machine`)
    try {
      await SCENARIOS[name].run()
    } catch (error) {
      record(name, '情境可以建立', `錯誤：${error.message.split('\n')[0]}`, 'FAIL')
      console.error(error)
    }
  }
} finally {
  disarm()
  close()
}

const cell = text => text.replaceAll('|', '\\|')
const table = [`### ${process.platform}/${process.arch}`, '| 情境 | 預期 | 實際 | 結果 |', '|---|---|---|---|',
  ...rows.map(r => `| ${cell(r.scenario)} | ${cell(r.expected)} | ${cell(r.actual)} | ${r.status} |`)].join('\n')
console.log(table)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`)
for (const row of rows) if (row.status === 'SKIP' && process.env.CI) console.log(`::warning::${row.scenario} was not verified: ${row.actual}`)
if (rows.length === 0 || rows.some(r => r.status === 'FAIL')) process.exitCode = 1
