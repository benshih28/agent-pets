#!/usr/bin/env node
// issue #57 可在 CI 重現的連接埠情境，一律經過插件實際呼叫的 PluginLocalPortsController。
// 會用 sudo、docker、systemd 與 WSL 建立環境，只在用完即丟的 CI runner 上跑（--only 可挑情境）。
import { execFile, spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir, tmpdir, userInfo } from 'node:os'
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
// 改寫標題：清單上的名稱要取自執行檔，不受程序自稱的影響。
const SERVER_SCRIPT = "process.title='x: /a/limactl';require('node:net').createServer().listen(Number(process.argv[1]),'127.0.0.1',()=>console.log('PID '+process.pid));setInterval(()=>{},1<<30)"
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

async function inspect(port, accept) {
  return verdicts(await waitEntries(port, accept))
}

/** 不等它出現：用在預期可能不列出的情境。 */
async function inspectNow(port) {
  const ports = controller()
  return verdicts({ ports, found: await entriesFor(ports, port) })
}

/** 確認框一律取消：`cancelled` 代表通過保護規則、使用者按確定就會結束它。 */
async function verdicts({ ports, found }) {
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

const CONTAINER_IMAGE = 'docker.io/library/busybox:latest'
const CONTAINER_SERVER = ['httpd', '-f', '-p', '8080']
const forwarded = results => results.length > 0
  && results.every(r => r.verdict === 'process_protected' && (r.name === null ? r.via === null : r.via === 'container'))

/** 發佈一個 port 並檢查；HOLDER 是 root 看到的真正持有者，供對照。 */
async function publishedPort(label, tool, args, env = process.env) {
  // 自己挑 port：兩個 Docker 都從 32768 開始配，會撞在一起。
  const port = await freePort()
  const id = (await command(tool, ['run', '-d', '-p', `${port}:8080`, ...args, CONTAINER_IMAGE, ...CONTAINER_SERVER], { env })).trim().split('\n').at(-1)
  try {
    const results = await inspect(port)
    console.log(`HOLDER ${label}: ${(await command('sudo', ['-n', 'ss', '-Hltnp', `sport = :${port}`])).trim()}`)
    check(label, '看得到名稱時 via=container，看不到時只顯示 port；都不能結束', results, forwarded(results))
  } finally {
    quiet(tool, ['rm', '-f', id], { env })
  }
}

async function allowUserNamespaces() {
  // 理由見 docs/dev/e2e-without-keychain.md。
  await command('sudo', ['-n', 'sysctl', '-w', 'kernel.apparmor_restrict_unprivileged_userns=0'])
}

async function rootlessDockerScenario() {
  await allowUserNamespaces()
  await enableUserSystemd()
  const version = (await command('docker', ['version', '--format', '{{.Server.Version}}'])).trim()
  const directory = mkdtempSync(join(tmpdir(), 'agent-pets-rootless-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  const archive = join(directory, 'extras.tgz')
  await command('curl', ['-fsSL', '-o', archive, `https://download.docker.com/linux/static/stable/x86_64/docker-rootless-extras-${version}.tgz`])
  await command('tar', ['-xzf', archive, '-C', directory, '--strip-components=1'])
  for (const [network, driver] of [['slirp4netns', 'builtin'], ['slirp4netns', 'slirp4netns'], ['pasta', 'implicit']]) {
    const env = {
      ...process.env, PATH: `${directory}:${process.env.PATH}`, HOME: join(directory, `home-${driver}`),
      DOCKERD_ROOTLESS_ROOTLESSKIT_NET: network, DOCKERD_ROOTLESS_ROOTLESSKIT_PORT_DRIVER: driver,
      XDG_RUNTIME_DIR: join(directory, `run-${driver}`),
    }
    mkdirSync(env.HOME)
    mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 })
    const daemon = spawn(join(directory, 'dockerd-rootless.sh'), ['--exec-opt', 'native.cgroupdriver=cgroupfs'], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let log = ''
    for (const stream of [daemon.stdout, daemon.stderr]) stream.on('data', chunk => { log += chunk })
    const stop = () => { try { process.kill(-daemon.pid, 'SIGTERM') } catch {} }
    cleanups.push(stop)
    const client = { ...env, DOCKER_HOST: `unix://${env.XDG_RUNTIME_DIR}/docker.sock` }
    const label = `rootless Docker 發佈的 port（${network}＋${driver}）`
    try {
      const deadline = Date.now() + WAIT_MS
      while (quiet('docker', ['info'], { env: client }).status !== 0) {
        if (Date.now() > deadline) throw new Error(`the rootless daemon did not start: ${log.slice(-1500)}`)
        await sleep(500)
      }
      await publishedPort(label, 'docker', [], client)
    } catch (error) {
      record(label, '情境可以建立', `錯誤：${error.message.slice(0, 1800)}`, 'FAIL')
    } finally {
      stop()
    }
  }
}

async function rootlessPodmanScenario() {
  await allowUserNamespaces()
  console.log(await command('podman', ['--version']))
  for (const network of [null, 'bridge', 'slirp4netns', 'slirp4netns:port_handler=slirp4netns', 'pasta']) {
    const label = `rootless Podman 發佈的 port（${network ?? '預設網路'}）`
    try {
      await publishedPort(label, 'podman', network ? ['--network', network] : [])
    } catch (error) {
      record(label, '情境可以建立', `錯誤：${error.message.slice(0, 1000)}`, 'FAIL')
    }
  }
}

/** Lima（colima）的轉發方式：一條常駐的 ssh 連線，控制 socket 叫 ssh.sock。這裡接到自己的 sshd，不必開虛擬機。 */
async function limaSshScenario() {
  const directory = mkdtempSync(join(homedir(), '.agent-pets-ssh-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  const [hostKey, userKey, socket, authorized] = ['host', 'user', 'ssh.sock', 'authorized'].map(name => join(directory, name))
  for (const key of [hostKey, userKey]) await command('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key])
  writeFileSync(authorized, readFileSync(`${userKey}.pub`), { mode: 0o600 })
  const [sshdPort, port] = [await freePort(), await freePort()]
  // Linux 的 runner 帳號沒有密碼，只有 root 的 sshd 經 PAM 才放行。
  const isLinux = process.platform === 'linux'
  if (isLinux) await command('sudo', ['-n', 'mkdir', '-p', '/run/sshd'])
  const pidFile = join(directory, 'sshd.pid')
  const sshd = ['/usr/sbin/sshd', '-f', '/dev/null', '-h', hostKey, '-p', String(sshdPort),
    ...[`AuthorizedKeysFile ${authorized}`, 'StrictModes no', `UsePAM ${isLinux ? 'yes' : 'no'}`, `PidFile ${pidFile}`].flatMap(option => ['-o', option])]
  await (isLinux ? command('sudo', ['-n', ...sshd]) : command(sshd[0], sshd.slice(1)))
  cleanups.push(() => quiet(isLinux ? 'sudo' : 'sh', isLinux ? ['-n', 'pkill', '-F', pidFile] : ['-c', `kill "$(cat '${pidFile}')"`]))
  const options = ['-F', '/dev/null', '-o', `ControlPath=${socket}`]
  cleanups.push(() => quiet('ssh', [...options, '-O', 'exit', '127.0.0.1']))
  // 背景的 ssh 會一直握著輸出，所以不接。
  const opened = quiet('ssh', [...options, '-i', userKey, '-p', String(sshdPort), '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null',
    '-o', 'ControlMaster=yes', '-o', 'ControlPersist=yes', '-o', 'BatchMode=yes', '127.0.0.1', 'true'])
  if (opened.status !== 0) throw new Error(`ssh exited with ${opened.status}`)
  await command('ssh', [...options, '-O', 'forward', '-L', `127.0.0.1:${port}:127.0.0.1:1`, '127.0.0.1'])
  const results = await inspect(port)
  check('Lima／colima 的 ssh 轉發', 'name=ssh、via=container、不能結束', results,
    results.length === 1 && results[0].name === 'ssh' && results[0].via === 'container' && results[0].verdict === 'process_protected')
}

async function systemdScenario(user) {
  const unit = `agent-pets-ci-${user ? 'user' : 'system'}`
  const port = await freePort()
  const scope = user ? ['--user'] : []
  const run = (tool, args) => user ? command(tool, [...scope, ...args]) : command('sudo', ['-n', tool, ...args])
  cleanups.push(() => quiet(user ? 'systemctl' : 'sudo', [...(user ? scope : ['-n', 'systemctl']), 'stop', `${unit}.socket`, `${unit}.service`]))
  const trigger = async () => {
    await canConnect(port)
    await run('systemctl', ['is-active', `${unit}.service`])
  }
  await run('systemd-run', [...(user ? [] : [`--uid=${userInfo().uid}`]), `--unit=${unit}`, `--socket-property=ListenStream=127.0.0.1:${port}`, '/bin/sleep', '600'])
  const before = await inspect(port)
  const label = user ? 'systemd --user 的 socket activation' : 'systemd 系統層 socket activation'
  if (!user) {
    check(`${label}（尚未啟動服務）`, '只顯示 port（socket 由 root 的 pid 1 持有），不能結束', before, portOnly(before))
    await trigger()
    const after = await inspect(port)
    check(`${label}（服務以目前使用者執行）`, '只顯示 port（socket 仍屬於 root），不能結束', after, portOnly(after))
    return
  }
  // 使用者的 systemd 帶有額外的 capability 時，同一個使用者也讀不到它的 /proc/<pid>/fd，名稱就會是 null。
  check(`${label}（尚未啟動服務）`, '列出 port，持有者是使用者的 systemd 或查不到，不能提供結束', before,
    before.length > 0 && before.every(result => ['systemd', null].includes(result.name) && !result.offered))
  await trigger()
  const after = await inspect(port, found => found.length > 1)
  check(`${label}（服務已啟動）`, '可結束服務本身，但不能提供結束 systemd', after,
    after.some(result => result.offered) && after.every(result => result.offered === (result.name !== 'systemd')))
  const ports = controller(createProcessControl(), async () => true)
  const service = (await entriesFor(ports, port)).find(entry => entry.processName === 'sleep')
  const ended = await ports.terminate(PLUGIN, service.id, true)
  record(`${label}（結束服務）`, 'still_listening：程序結束，但 systemd 仍開著 port', `結束→${ended.ok ? ended.value.result : ended.error}`,
    ended.ok && ended.value.result === 'still_listening' ? 'PASS' : 'FAIL')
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

const canConnect = port => new Promise(done => {
  const socket = connect({ port, host: '127.0.0.1', timeout: 3_000 })
  socket.once('connect', () => { socket.destroy(); done(true) })
  for (const event of ['error', 'timeout']) socket.once(event, () => { socket.destroy(); done(false) })
})

async function wslServer() {
  const port = await freePort()
  // 用 -e 而不是 --：後者會先經過一層 shell 展開。
  const server = spawn('wsl.exe', ['-d', WSL_DISTRO, '-e', 'sh', '-c', `while true; do nc -l -p ${port}; done`], { stdio: 'ignore' })
  try {
    const listening = `for i in $(seq 100); do netstat -ltn | grep -q ':${port} ' && exit 0; sleep 0.2; done; exit 1`
    await command('wsl.exe', ['-d', WSL_DISTRO, '-e', 'sh', '-c', listening])
    const networking = (await command('wsl.exe', ['-d', WSL_DISTRO, '-e', 'wslinfo', '--networking-mode']).catch(error => `unknown (${error.message.split('\n')[0]})`)).trim()
    await sleep(3_000)
    const results = await inspectNow(port)
    return { results, networking, reachable: await canConnect(port) }
  } finally {
    server.kill('SIGKILL')
  }
}

// Mirrored 不在這裡：CI 的 Windows Server 不支援（HNS 回 0x803b0015），WSL 會退回沒有網路。
const WSL_MODES = [
  {
    name: 'NAT', config: null, expected: '由 wslrelay.exe 轉發：via=wsl、不能結束',
    passed: (results, reachable) => reachable && results.length > 0 && results.every(r => r.via === 'wsl' && r.verdict === 'process_protected'),
  },
  {
    name: 'NAT、localhostForwarding=false', config: 'localhostForwarding=false', expected: 'Windows 連不到，也不列出',
    passed: (results, reachable) => !reachable && results.length === 0,
  },
]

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
  if (version === 1) {
    // 文件只描述轉發的情況；WSL1 沒有轉發程序，這裡只記錄觀察結果。
    const { results } = await wslServer()
    record(`${WSL_SCENARIO}（WSL1）`, `文件未定義（WSL2 不可用：${failures.join('；')}）`, describe(results), 'INFO')
    return
  }
  console.log((await command('wsl.exe', ['--version'], { encoding: 'utf16le' }).catch(error => String(error))).trim())
  const config = join(homedir(), '.wslconfig')
  if (existsSync(config)) throw new Error(`${config} already exists`)
  cleanups.push(() => rmSync(config, { force: true }))
  for (const mode of WSL_MODES) {
    if (mode.config) writeFileSync(config, `[wsl2]\n${mode.config}\n`)
    await command('wsl.exe', ['--shutdown'])
    const { results, reachable, networking } = await wslServer()
    const scenario = `${WSL_SCENARIO}（WSL2 ${mode.name}）`
    const actual = `${describe(results)}；Windows 連 127.0.0.1 ${reachable ? '成功' : '失敗'}；wslinfo=${networking}`
    record(scenario, mode.expected, actual, networking === 'nat' && mode.passed(results, reachable) ? 'PASS' : 'FAIL')
  }
}

const SCENARIOS = {
  own: {
    platforms: ['linux', 'darwin', 'win32'],
    async run() {
      const { port } = await ownServer()
      const results = await inspect(port)
      check('自己啟動的 server（對照組，標題改成 limactl）', 'name=node、owned、via=null、可以結束', results,
        results.length === 1 && /^node(\.exe)?$/.test(results[0].name) && results[0].owned && results[0].via === null && results[0].offered)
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
  'docker-rootless': { platforms: ['linux'], changesMachine: true, run: rootlessDockerScenario },
  'podman-rootless': { platforms: ['linux'], changesMachine: true, run: rootlessPodmanScenario },
  'lima-ssh': { platforms: ['linux', 'darwin'], changesMachine: true, run: limaSshScenario },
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
