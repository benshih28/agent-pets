#!/usr/bin/env node
// 打包版冒煙測試：正式打包的 app 固定使用 17373–17375，只在沒有其他 Agent Pets 的機器（CI runner）上跑。
// 用法：ci-packaged-smoke.mjs (--unpacked <release 子目錄> | --nsis <安裝檔> | --portable <可攜版> | --dmg <映像檔>) [--tolerate-quit-hang]
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { evaluateIn, listTargets } from './lib/cdp.mjs'
import { findBusyPort, freePort, guard, isPortFree, requireDisposableMachine, ROOT_PREFIX, sleep, startProcess } from './lib/isolated-app.mjs'

const repoRoot = resolve(import.meta.dirname, '..')
const { DEFAULT_LOCAL_PORTS, DEPLOY_DIR_NAME, DEPLOY_FILES, LOCAL_WIRE_HEADERS, LOCAL_WIRE_HOST, LOCAL_WIRE_PATHS } =
  await import(pathToFileURL(join(repoRoot, 'shared/types/local-wire.ts')).href)

const PRODUCT = 'Agent Pets'
const TIMEOUT_MS = 90_000
const QUIT_TIMEOUT_MS = 30_000
const TOOL_TIMEOUT_MS = 180_000
const WATCHDOG_MS = 8 * 60_000
const EXPECTED_STATE = 'thinking'
const isWindows = process.platform === 'win32'
const isMac = process.platform === 'darwin'
const tolerateQuitHang = process.argv.includes('--tolerate-quit-hang')

const argString = name => {
  const index = process.argv.indexOf(name)
  return index >= 0 && process.argv[index + 1] ? resolve(process.argv[index + 1]) : null
}

const root = mkdtempSync(join(tmpdir(), ROOT_PREFIX))
const home = join(root, 'home')
const userData = join(root, 'ud')
let run = null
const cleanups = []

function fail(message) {
  throw new Error(message)
}

const ok = message => console.log(`PACKAGED OK: ${message}`)

function tool(file, args, options = {}) {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: TOOL_TIMEOUT_MS, ...options })
  if (result.status !== 0) fail(`${file} ${args.join(' ')} failed (${result.status ?? result.error?.message ?? result.signal}): ${result.stderr ?? ''}`)
  return result.stdout
}

/** 回傳 { executable, resources }；resources 是函式時，啟動後才找得到。安裝類來源會把還原動作放進 cleanups。 */
const SOURCES = {
  '--unpacked': directory => {
    if (isMac) return macBundle(join(directory, `${PRODUCT}.app`))
    // electron-builder 的 Linux 執行檔名取自 package name，Windows 取自 productName。
    const executable = join(directory, isWindows ? `${PRODUCT}.exe` : 'agent-pets')
    return { executable, resources: join(directory, 'resources') }
  },
  '--nsis': installer => {
    if (!isWindows) fail('--nsis needs Windows')
    requireDisposableMachine('this runs the real installer and uninstaller')
    const target = join(root, 'installed')
    // NSIS 規定 /D= 與 _?= 必須是最後一個參數且不加引號。
    tool(installer, ['/S', `/D=${target}`], { windowsVerbatimArguments: true })
    const executable = join(target, `${PRODUCT}.exe`)
    if (!existsSync(executable)) fail(`silent install did not create ${executable}`)
    ok(`silent install (/S) created ${executable}`)
    const uninstaller = join(target, `Uninstall ${PRODUCT}.exe`)
    cleanups.push({
      description: 'silent uninstall',
      run() {
        // verbatim 模式下帶空白的程式路徑要自己在 argv0 加引號，否則 NSIS 解析不出後面的參數。
        tool(uninstaller, ['/S', `_?=${target}`], { windowsVerbatimArguments: true, argv0: `"${uninstaller}"` })
        if (existsSync(executable)) fail(`uninstall left ${executable} behind`)
        ok('silent uninstall removed the application')
      },
    })
    return { executable, resources: join(target, 'resources') }
  },
  '--portable': executable => {
    if (!isWindows) fail('--portable needs Windows')
    // 可攜版啟動時才把自己解壓到暫存目錄，結束後刪掉；指定目錄才找得到，也才驗得到有沒有留下東西。
    const temporary = join(root, 'portable')
    mkdirSync(temporary)
    const extracted = () => readdirSync(temporary, { recursive: true }).map(String)
    return {
      executable,
      environment: { TEMP: temporary, TMP: temporary },
      resources() {
        const archive = extracted().find(file => basename(file) === 'app.asar')
        if (!archive) fail(`the portable app did not extract itself into ${temporary}`)
        return join(temporary, dirname(archive))
      },
      afterQuit() {
        const left = extracted().filter(file => basename(file) === 'app.asar')
        if (left.length > 0) fail(`the portable app left ${left.join(', ')} behind`)
        ok('the portable app removed what it had extracted')
      },
    }
  },
  '--dmg': image => {
    if (!isMac) fail('--dmg needs macOS')
    const mountPoint = join(root, 'mount')
    mkdirSync(mountPoint)
    tool('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mountPoint, image])
    const bundle = join(root, `${PRODUCT}.app`)
    try {
      tool('/bin/cp', ['-R', join(mountPoint, `${PRODUCT}.app`), bundle])
    } finally {
      tool('/usr/bin/hdiutil', ['detach', mountPoint, '-force'])
    }
    ok(`copied ${PRODUCT}.app out of the dmg and detached it`)
    return macBundle(bundle)
  },
}

function macBundle(bundle) {
  return { executable: join(bundle, 'Contents', 'MacOS', PRODUCT), resources: join(bundle, 'Contents', 'Resources') }
}

// 只給 app 需要的環境變數，不帶 CI 的 token；login shell 換成只回報目前 Node 的腳本，因為全新 HOME 沒有使用者的 shell 設定。
function appEnvironment() {
  const keep = ['PATH', 'PATHEXT', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP', 'USER', 'LOGNAME', 'USERNAME', 'SYSTEMROOT', 'WINDIR',
    'SYSTEMDRIVE', 'COMSPEC', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR']
  const env = Object.fromEntries(keep.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]))
  env.HOME = home
  env.USERPROFILE = home
  env.APPDATA = join(home, 'AppData', 'Roaming')
  env.LOCALAPPDATA = join(home, 'AppData', 'Local')
  if (!isWindows) {
    const shell = join(root, 'login-shell.sh')
    writeFileSync(shell, `#!/bin/sh\necho '${process.execPath}'\n`)
    chmodSync(shell, 0o755)
    env.SHELL = shell
    env.PATH = `${dirname(process.execPath)}:${env.PATH}`
  }
  return env
}

// 打包版依平台挑 koffi 的原生檔；少了它只有用到時才會壞，所以直接檢查打包內容。
function checkKoffiBinary(resources) {
  const unpacked = join(resources, 'app.asar.unpacked', 'node_modules')
  const wanted = `${process.platform}_${process.arch}`
  const files = existsSync(unpacked) ? readdirSync(unpacked, { recursive: true }).map(file => String(file).replaceAll('\\', '/')) : []
  const found = files.find(file => file.endsWith(`/${wanted}/koffi.node`))
  if (!found) fail(`no koffi native binary for ${wanted} in ${unpacked}`)
  ok(`koffi native binary present: ${found}`)
}

const pageTarget = hash => target => target.type === 'page' && target.url === `agent-pets://app/index.html${hash}`

async function sessionState(debugPort, sessionId) {
  return evaluateIn(debugPort, pageTarget(''), `(() => {
    const store = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia._s.get('agent')
    if (!store) return { ready: false }
    const session = Object.values(store.sessions).find(s => s.sessionId === ${JSON.stringify(sessionId)})
    return { ready: true, state: session?.state ?? null }
  })()`).catch(() => ({ ready: false }))
}

function runHook(hook, payload, env) {
  return new Promise((done, reject) => {
    const child = spawn(hook.command, hook.args ?? [], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('hook did not exit within 30s')) }, 30_000)
    child.once('error', reject)
    child.once('exit', code => {
      clearTimeout(timer)
      if (code === 0) done()
      else reject(new Error(`hook exited with ${code}: ${stderr}`))
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

async function smoke({ executable, resources, environment = {}, afterQuit = () => {} }) {
  if (!existsSync(executable)) fail(`${executable} does not exist`)
  if (typeof resources === 'string') checkKoffiBinary(resources)
  const eventPort = DEFAULT_LOCAL_PORTS.event
  const debugPort = await freePort()
  const busy = await findBusyPort([...Object.values(DEFAULT_LOCAL_PORTS), debugPort])
  if (busy !== null) fail(`port ${busy} is already in use; the packaged app cannot be tested on this machine`)
  const env = { ...appEnvironment(), ...environment }
  run = startProcess(executable, [`--remote-debugging-port=${debugPort}`, `--user-data-dir=${userData}`], { cwd: root, env })
  const wait = (description, probe, ms = TIMEOUT_MS) => run.waitFor(description, probe, { timeoutMs: ms })

  await wait('pet renderer', async () => (await listTargets(debugPort).catch(() => [])).some(pageTarget('')))
  if (typeof resources === 'function') checkKoffiBinary(resources())
  const bridge = await wait('preload bridge', () => evaluateIn(debugPort, pageTarget(''),
    `typeof window.electronAPI?.quitApp === 'function' && Object.keys(window.electronAPI).length`).catch(() => null))
  ok(`preload bridge exposes ${bridge} members on agent-pets://app`)

  const tokenPath = join(home, DEPLOY_DIR_NAME, DEPLOY_FILES.eventToken)
  const token = await wait('event token file', () => existsSync(tokenPath) && readFileSync(tokenPath, 'utf8').trim())
  await wait('renderer agent store', async () => (await sessionState(debugPort, '')).ready)

  const sessionId = `ci-packaged-${Date.now().toString(36)}`
  const post = () => fetch(`http://${LOCAL_WIRE_HOST}:${eventPort}${LOCAL_WIRE_PATHS.events}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [LOCAL_WIRE_HEADERS.eventToken]: token },
    signal: AbortSignal.timeout(5_000),
    body: JSON.stringify({ source: 'claude', sessionId, project: 'ci-packaged', state: EXPECTED_STATE, originalEvent: 'UserPromptSubmit', timestamp: Date.now() }),
  })
  // token 檔先寫、事件埠後開，所以只在連線被拒時重試。
  const response = await wait('event server', () => post().catch(error => (error.cause?.code === 'ECONNREFUSED' ? null : Promise.reject(error))))
  if (response.status !== 204) fail(`event POST returned HTTP ${response.status}, expected 204`)
  await wait(`posted session "${EXPECTED_STATE}"`, async () => (await sessionState(debugPort, sessionId)).state === EXPECTED_STATE, 15_000)
  ok(`POST ${LOCAL_WIRE_PATHS.events} returned 204 and the pinia store shows ${EXPECTED_STATE}`)

  // 由打包版自己部署 hook（走 resources/integrations 與 Node 偵測），再照它寫進設定的指令執行一次。
  await evaluateIn(debugPort, pageTarget(''), 'window.electronAPI.openPanel()')
  await wait('panel renderer', async () => (await listTargets(debugPort)).some(pageTarget('#panel')))
  const installed = await wait('panel bridge', () => evaluateIn(debugPort, pageTarget('#panel'),
    `window.electronAPI ? window.electronAPI.installIntegrations('claudeCode') : null`, 60_000).catch(error => (error.timedOut ? Promise.reject(error) : null)))
  if (!installed.ok) fail(`installIntegrations('claudeCode') failed: ${installed.error}`)
  const settings = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'))
  const hook = settings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]
  const deployed = join(home, DEPLOY_DIR_NAME, DEPLOY_FILES.hookScript)
  if (!hook || !existsSync(deployed)) fail('the hook was not deployed or not written to the Claude Code settings')
  const hookSession = `ci-hook-${Date.now().toString(36)}`
  await runHook(hook, { hook_event_name: 'UserPromptSubmit', session_id: hookSession, cwd: root, prompt: 'ci' }, env)
  await wait(`hook session "${EXPECTED_STATE}"`, async () => (await sessionState(debugPort, hookSession)).state === EXPECTED_STATE, 15_000)
  ok(`deployed ${DEPLOY_FILES.hookScript} ran once with ${hook.command} and was delivered`)

  await evaluateIn(debugPort, pageTarget(''), 'window.electronAPI.quitApp()').catch(error => {
    if (!error.closed) throw error
  })
  const outcome = await Promise.race([run.exited, sleep(QUIT_TIMEOUT_MS).then(() => null)])
  if (!outcome) {
    if (!(tolerateQuitHang && await isPortFree(eventPort))) fail(`app did not exit within ${QUIT_TIMEOUT_MS / 1000}s after quit`)
    console.warn('PACKAGED WARN: shutdown ran (event port closed) but the process did not exit; killing it (--tolerate-quit-hang)')
    run.kill()
    return
  }
  if (outcome.code !== 0) fail(`app exited with code ${outcome.code ?? outcome.signal}`)
  ok('app quit cleanly (exit 0)')
  afterQuit()
}

function printLogs() {
  console.error('--- app output tail ---')
  console.error(run?.logTail(60) ?? '')
  const logs = join(userData, 'logs')
  if (!existsSync(logs)) return
  for (const name of readdirSync(logs).filter(file => file.endsWith('.log'))) {
    console.error(`--- ${name} ---`)
    console.error(readFileSync(join(logs, name), 'utf8').split('\n').slice(-60).join('\n'))
  }
}

const close = () => {
  run?.kill()
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }) } catch (error) {
    console.warn(`PACKAGED WARN: could not remove temp root: ${error.message}`)
  }
}

const disarm = guard(close, { watchdogMs: WATCHDOG_MS, onWatchdog: () => { console.error('PACKAGED FAIL: watchdog fired'); printLogs() } })

try {
  mkdirSync(home)
  mkdirSync(userData)
  const flag = Object.keys(SOURCES).find(name => argString(name))
  if (!flag) fail(`pass one of ${Object.keys(SOURCES).join(', ')}`)
  console.log(`PACKAGED: ${flag} ${argString(flag)} on ${process.platform}/${process.arch}`)
  await smoke(SOURCES[flag](argString(flag)))
} catch (error) {
  process.exitCode = 1
  console.error(`PACKAGED FAIL: ${error.message}`)
  printLogs()
} finally {
  run?.kill()
  for (const cleanup of cleanups) {
    try { cleanup.run() } catch (error) {
      process.exitCode = 1
      console.error(`PACKAGED FAIL: ${cleanup.description}: ${error.message}`)
    }
  }
  disarm()
  close()
}
