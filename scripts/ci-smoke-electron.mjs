#!/usr/bin/env node
// 本機執行請一律加 --offscreen，視窗才不會出現在螢幕上。
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { evaluateIn } from './lib/cdp.mjs'
import { createIsolatedApp, findBusyPort, freePort, guard, isPortFree, sleep } from './lib/isolated-app.mjs'

const repoRoot = resolve(import.meta.dirname, '..')
const { DEPLOY_DIR_NAME, DEPLOY_FILES, LOCAL_WIRE_HEADERS, LOCAL_WIRE_HOST, LOCAL_WIRE_PATHS } =
  await import(pathToFileURL(join(repoRoot, 'shared/types/local-wire.ts')).href)

const argValue = (name, fallback) => {
  const index = process.argv.indexOf(name)
  const value = index >= 0 ? Number(process.argv[index + 1]) : fallback
  if (!Number.isInteger(value) || value <= 0) fail(`${name} must be a positive integer`)
  return value
}
// 預設值刻意避開隔離啟動器的 27373／9348／9349，本機同時跑其他 e2e 也不衝突。
const hookPortBase = argValue('--hook-port-base', 28_573)
// 沒指定的埠向作業系統要空閒埠，避免連到其他工作樹正在跑的 app。
const inspectPort = process.argv.includes('--inspect-port') ? argValue('--inspect-port') : await freePort()
const debugPort = process.argv.includes('--debug-port') ? argValue('--debug-port') : await freePort()
const timeoutMs = argValue('--timeout', 60) * 1000
const offscreen = process.argv.includes('--offscreen')
// 部分 macOS 環境（例如沒有 GUI session 的沙盒）連空白的 Electron app 呼叫 app.quit() 都可能卡住，與本 app 無關。
const tolerateQuitHang = process.argv.includes('--tolerate-quit-hang')

const EXPECTED_STATE = 'thinking'
const SESSION_ID = `ci-smoke-${Date.now().toString(36)}`
const QUIT_TIMEOUT_MS = 20_000
const REQUEST_TIMEOUT_MS = 5_000
// --timeout 之外還要容納 session 狀態（15 秒）與退出（20 秒）的等待。
const WATCHDOG_SLACK_MS = 60_000

let app = null
let run = null

function fail(message) {
  throw new Error(message)
}

const rendererState = sessionId => evaluateIn(debugPort, t => t.type === 'page' && t.url.endsWith('index.html'), `(() => {
  const store = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia._s.get('agent')
  if (!store) return { ready: false }
  const session = Object.values(store.sessions).find(s => s.sessionId === ${JSON.stringify(sessionId)})
  return { ready: true, state: session?.state ?? null }
})()`).then(value => value ?? { ready: false }, () => ({ ready: false }))

async function main() {
  // 埠被佔用時會連到別的 app，把事件或退出指令送錯對象。
  const busy = await findBusyPort([hookPortBase, hookPortBase + 1, hookPortBase + 2, inspectPort, debugPort])
  if (busy !== null) fail(`port ${busy} is already in use; choose another with --hook-port-base/--inspect-port/--debug-port`)
  run = app.start([
    '--hook-port-base', String(hookPortBase),
    '--inspect-port', String(inspectPort),
    '--debug-port', String(debugPort),
    ...(offscreen ? ['--offscreen'] : []),
  ])
  const wait = (description, probe, ms = timeoutMs) => run.waitFor(description, probe, { timeoutMs: ms })
  await run.ready({ timeoutMs })
  await wait('event server listening', () => run.log.includes(`listening on http://${LOCAL_WIRE_HOST}:${hookPortBase}${LOCAL_WIRE_PATHS.events}`))

  const tokenPath = join(app.root, 'home', DEPLOY_DIR_NAME, DEPLOY_FILES.eventToken)
  const token = (await wait('event token file', () => existsSync(tokenPath) && readFileSync(tokenPath, 'utf8').trim())).trim()
  await wait('renderer agent store', async () => (await rendererState(SESSION_ID)).ready)

  const response = await fetch(`http://${LOCAL_WIRE_HOST}:${hookPortBase}${LOCAL_WIRE_PATHS.events}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [LOCAL_WIRE_HEADERS.eventToken]: token },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: JSON.stringify({
      source: 'claude',
      sessionId: SESSION_ID,
      project: 'ci-smoke',
      state: EXPECTED_STATE,
      originalEvent: 'UserPromptSubmit',
      timestamp: Date.now(),
    }),
  })
  if (response.status !== 204) fail(`event POST returned HTTP ${response.status}, expected 204`)

  const seen = await wait(`session state "${EXPECTED_STATE}"`, async () => {
    const { state } = await rendererState(SESSION_ID)
    return state === EXPECTED_STATE ? state : null
  }, 15_000)
  console.log(`SMOKE OK: event accepted (204), renderer store shows session ${SESSION_ID} as ${seen}`)

  // inspector 掛在主程序的 bootstrap.cjs（CJS），所以 process.mainModule 可用。
  // 送出後主程序可能不回應也不關 socket；逾時不算失敗，交給下面的退出時限判斷。
  // app.quit() 會讓 socket 在回應前就關閉，視為成功送達。
  await evaluateIn(inspectPort, () => true, `process.mainModule.require('electron').app.quit()`).catch(error => {
    if (error.closed) return
    if (!error.timedOut) throw error
    console.warn(`SMOKE WARN: ${error.message}; waiting for the app to exit anyway`)
  })
  const outcome = await Promise.race([run.exited, sleep(QUIT_TIMEOUT_MS).then(() => null)])
  if (!outcome) {
    const teardownRan = await isPortFree(hookPortBase)
    if (!(tolerateQuitHang && teardownRan)) fail(`app did not exit within ${QUIT_TIMEOUT_MS / 1000}s after app.quit()`)
    console.warn('SMOKE WARN: shutdown ran (event port closed) but the process did not exit; killing it (--tolerate-quit-hang)')
    return
  }
  if (outcome.code !== 0) fail(`app exited with code ${outcome.code ?? outcome.signal}`)
  console.log('SMOKE OK: app quit cleanly (exit 0)')
}

const printLogTail = () => {
  console.error('--- app log tail ---')
  console.error(run?.logTail(60) ?? '')
}
const close = () => {
  try { app?.close() } catch (error) { console.error(`SMOKE WARN: could not remove temp root: ${error.message}`) }
}

// 任何一步卡住時要自己結束，免得拖到 job 逾時才被取消（連日誌都看不到）。
const disarm = guard(close, {
  watchdogMs: timeoutMs + WATCHDOG_SLACK_MS,
  onWatchdog: () => {
    console.error(`SMOKE FAIL: watchdog fired after ${(timeoutMs + WATCHDOG_SLACK_MS) / 1000}s; the smoke test is hung`)
    printLogTail()
  },
})

try {
  app = createIsolatedApp({ cwd: repoRoot })
  await main()
} catch (error) {
  process.exitCode = 1
  console.error(`SMOKE FAIL: ${error.message}`)
  printLogTail()
} finally {
  disarm()
  app?.close()
}
