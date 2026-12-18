#!/usr/bin/env node
// 以 scripts/e2e-isolated-electron.mjs 啟動隔離的真實 Electron（一律螢幕外），安裝 port-manager/plugin，驗證插件自己的行為：
// 面板、自動更新、開啟與結束、釘選與忽略、設定、tray 暫停、徽章與更新同意。宿主的隔離與紅隊探測由 scripts/e2e-port-manager.mjs 負責。
// 只會對本腳本自己啟動的 server 動作；shell.openExternal 與 dialog.showMessageBox 由啟動器攔截，不會開啟真實瀏覽器或對話框。
// 用法（repo 根目錄，先 pnpm exec vite build）：node port-manager/scripts/e2e.mjs [--screenshots <目錄>]
import { spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..', '..')
const pluginRoot = join(repoRoot, 'port-manager', 'plugin')
const PLUGIN_ID = 'local-port-manager'
const REQUEST_TIMEOUT_MS = 5_000
const STEP_TIMEOUT_MS = 30_000
const NOTIFICATION_TIMEOUT_MS = 100_000
const WATCHDOG_MS = 1_500_000
const PANEL_REFRESH_MS = 10_000
const REFRESH_TOLERANCE_MS = 2_000
const screenshotIndex = process.argv.indexOf('--screenshots')
const screenshotDirectory = screenshotIndex >= 0 && process.argv[screenshotIndex + 1] ? resolve(process.argv[screenshotIndex + 1]) : null

const argValue = (name, fallback) => {
  const index = process.argv.indexOf(name)
  const value = index >= 0 ? Number(process.argv[index + 1]) : fallback
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`)
  return value
}
const freePort = () => new Promise((done, reject) => {
  const server = createNetServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    server.close(() => done(port))
  })
})
const hookPortBase = argValue('--hook-port-base', 28_700)
const inspectPort = process.argv.includes('--inspect-port') ? argValue('--inspect-port') : await freePort()
const debugPort = process.argv.includes('--debug-port') ? argValue('--debug-port') : await freePort()

let log = ''
let launcher = null
let appPid = null
let root = null
const servers = []
const children = []
const checks = []

const sleep = ms => new Promise(done => setTimeout(done, ms))
const fail = message => { throw new Error(message) }
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`)
}

async function waitFor(description, probe, ms = STEP_TIMEOUT_MS) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await Promise.resolve().then(probe).catch(() => null)
    if (value) return value
    if (launcher?.exitCode !== null && launcher?.exitCode !== undefined) fail(`app exited early while waiting for ${description}`)
    if (Date.now() > deadline) fail(`timed out waiting for ${description}`)
    await sleep(150)
  }
}

class Cdp {
  static async connect(url) {
    const ws = new WebSocket(url)
    await new Promise((done, reject) => {
      ws.addEventListener('open', done, { once: true })
      ws.addEventListener('error', () => reject(new Error('inspector socket error')), { once: true })
    })
    return new Cdp(ws)
  }

  constructor(ws) {
    this.ws = ws
    this.nextId = 1
    this.pending = new Map()
    this.handlers = new Map()
    ws.addEventListener('message', event => {
      const data = JSON.parse(String(event.data))
      if (data.id !== undefined) {
        const entry = this.pending.get(data.id)
        this.pending.delete(data.id)
        if (!entry) return
        if (data.error) entry.reject(new Error(JSON.stringify(data.error)))
        else entry.resolve(data.result)
      } else {
        for (const handler of this.handlers.get(data.method) ?? []) handler(data.params)
      }
    })
  }

  on(method, handler) {
    this.handlers.set(method, [...(this.handlers.get(method) ?? []), handler])
  }

  send(method, params = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    const id = this.nextId++
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)) }, timeoutMs)
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolvePromise(value) },
        reject: error => { clearTimeout(timer); reject(error) },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression, timeoutMs) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs)
    if (result.exceptionDetails) fail(`evaluate failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`)
    return result.result?.value
  }

  close() { try { this.ws.close() } catch {} }
}

const listTargets = async port => (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })).json()
async function connectTarget(port, filter) {
  const target = (await listTargets(port)).find(filter)
  if (!target) fail('inspector target not found')
  return Cdp.connect(target.webSocketDebuggerUrl)
}
const evaluateIn = async (port, filter, expression) => {
  const cdp = await connectTarget(port, filter)
  try { return await cdp.evaluate(expression) } finally { cdp.close() }
}
const mainEval = expression => evaluateIn(inspectPort, () => true, expression)
const isPluginView = target => target.type === 'page' && target.url.startsWith('agent-pets://plugin/') && !target.url.includes('/_shared/')
const e2eCall = async (port, filter, expression) => evaluateIn(port, filter, `(async () => { ${expression} })()`)

// 要被結束的 server 一定是獨立的子程序，不能是本驅動程序自己。
function startChildServer() {
  const child = spawn(process.execPath, ['-e', "const s = require('node:net').createServer(() => {}); s.listen(0, '127.0.0.1', () => console.log(s.address().port)); setInterval(() => {}, 1 << 30)"], { stdio: ['ignore', 'pipe', 'ignore'] })
  children.push(child)
  const exited = new Promise(done => child.once('exit', () => done(true)))
  return new Promise((done, reject) => {
    child.once('error', reject)
    child.stdout.once('data', chunk => done({ child, pid: child.pid, port: Number(String(chunk).trim()), exited }))
  })
}

const isAlive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

function startServer() {
  return new Promise(done => {
    const server = createHttpServer((_request, response) => response.end('ok'))
    server.listen(0, '127.0.0.1', () => {
      servers.push(server)
      done({ server, port: server.address().port })
    })
  })
}

function killChildren() {
  for (const child of children) { try { child.kill('SIGKILL') } catch {} }
}

function killApp() {
  if (appPid === null) return
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(appPid), '/t', '/f'], { stdio: 'ignore' })
  else { try { process.kill(appPid, 'SIGKILL') } catch {} }
  try { launcher?.kill() } catch {}
}

function removeRoot() {
  if (!root || !basename(root).startsWith('agent-pets-e2e-') || !fs.existsSync(root)) return
  if (fs.realpathSync(dirname(root)) !== fs.realpathSync(tmpdir())) return
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}

async function launch() {
  for (const port of [hookPortBase, hookPortBase + 1, hookPortBase + 2, inspectPort, debugPort]) {
    const free = await new Promise(done => {
      const probe = createNetServer()
      probe.once('error', () => done(false))
      probe.listen(port, '127.0.0.1', () => probe.close(() => done(true)))
    })
    if (!free) fail(`port ${port} is already in use`)
  }
  launcher = spawn(process.execPath, [
    join(repoRoot, 'scripts/e2e-isolated-electron.mjs'), '--offscreen',
    '--hook-port-base', String(hookPortBase), '--inspect-port', String(inspectPort), '--debug-port', String(debugPort),
  ], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [launcher.stdout, launcher.stderr]) stream.on('data', chunk => { log += chunk })
  const info = await waitFor('launcher info', () => {
    const line = log.split('\n').find(text => text.startsWith('{"root"'))
    return line ? JSON.parse(line) : null
  })
  root = info.root
  appPid = info.pid
  await waitFor('AGENT_PETS_E2E_READY', () => log.includes('AGENT_PETS_E2E_READY'))
  if (log.includes('AGENT_PETS_E2E_ABORT')) fail('isolation check aborted the app')
}

// webContents.sendInputEvent 走與真實滑鼠相同的輸入管線，事件的 isTrusted 為 true；程式化的 element.click() 則不是。
async function trustedClick(view, selector) {
  const rect = await view.evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); node.scrollIntoView({ block: 'center' }); const r = node.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
  await mainEval(`(() => {
    const wc = process.mainModule.require('electron').webContents.getAllWebContents()
      .find(item => !item.isDestroyed() && item.getURL().startsWith('agent-pets://plugin/') && !item.getURL().includes('/_shared/'))
    const point = { x: Math.round(${rect.x}), y: Math.round(${rect.y}) }
    wc.sendInputEvent({ type: 'mouseMove', ...point })
    wc.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 })
    return true
  })()`)
}

async function installProbe(panel, directory, { enable }) {
  await mainEval(`globalThis.__agentPetsE2E.dialogQueue.push(${JSON.stringify(directory)}); true`)
  const plan = await panel(`return await window.electronAPI.selectPluginFolder()`)
  if (!plan?.ok) fail(`probe selectPluginFolder failed: ${JSON.stringify(plan)}`)
  const id = JSON.parse(await readFile(join(directory, 'plugin.json'), 'utf8')).id
  const installed = await panel(`return await window.electronAPI.installPluginPlan(${JSON.stringify(plan.value.token)}, true, false)`)
  if (!installed?.ok) fail(`probe install failed: ${JSON.stringify(installed)}`)
  if (enable) {
    const enabled = await panel(`return await window.electronAPI.setPluginInstancePreferences(${JSON.stringify(id)}, { enabled: true })`)
    if (!enabled?.ok) fail(`probe enable failed: ${JSON.stringify(enabled)}`)
  }
  return id
}

const petTarget = target => target.type === 'page' && target.url === 'agent-pets://app/index.html'
const panelTarget = target => target.type === 'page' && target.url.endsWith('index.html#panel')

async function main() {
  await launch()
  check('isolated launch (fake safeStorage, offscreen)', /"fakeSafeStorage":true/.test(log))
  const fixture = await startServer()
  console.log(`test server 127.0.0.1:${fixture.port}, driver pid ${process.pid}`)

  await waitFor('pet window renderer', () => e2eCall(debugPort, petTarget, 'return typeof window.electronAPI?.togglePanel === "function"'))
  await e2eCall(debugPort, petTarget, 'window.electronAPI.togglePanel(); return true')
  await waitFor('panel window renderer', () => e2eCall(debugPort, panelTarget, 'return typeof window.electronAPI?.selectPluginFolder === "function"'))

  const panel = (expression) => e2eCall(debugPort, panelTarget, expression)
  await panel(`await window.electronAPI.setPluginGlobalPreferences({ pluginsEnabled: true, developerMode: true, resources: { scheduleMinIntervalSeconds: 30 } })`)
  await mainEval(`globalThis.__agentPetsE2E.dialogQueue.push(${JSON.stringify(pluginRoot)}); true`)
  const plan = await panel(`const plan = await window.electronAPI.selectPluginFolder(); return plan`)
  if (!plan?.ok) fail(`selectPluginFolder failed: ${JSON.stringify(plan)}`)
  check('install plan lists localPorts', JSON.stringify(plan.value.permissions?.localPorts) === '{"list":true,"openInBrowser":true,"terminate":true}', JSON.stringify(plan.value.permissions))
  const installed = await panel(`return await window.electronAPI.installPluginPlan(${JSON.stringify(plan.value.token)}, true, false)`)
  if (!installed?.ok) fail(`installPluginPlan failed: ${JSON.stringify(installed)}`)
  const enabled = await panel(`return await window.electronAPI.setPluginInstancePreferences(${JSON.stringify(PLUGIN_ID)}, { enabled: true })`)
  if (!enabled?.ok) fail(`enable failed: ${JSON.stringify(enabled)}`)
  await waitFor('plugin enabled', async () => {
    const snapshot = await panel('return await window.electronAPI.getPluginPanelSnapshot()')
    return snapshot?.value?.plugins?.find(plugin => plugin.id === PLUGIN_ID)?.status === 'enabled'
  })
  check('plugin enabled', true)
  // 啟動時 Worker 會立刻輪詢建立基準；等過快取 TTL（5 秒）再啟動第二個 server，它就一定不在基準裡。若基準誤含它，後面等通知會逾時而失敗。
  await sleep(8_000)

  const second = await startServer()
  const baselineCalls = await mainEval('globalThis.__agentPetsE2E.shellOpenExternalCalls.length')
  check('nothing opened before any click', baselineCalls === 0, baselineCalls)

  await e2eCall(debugPort, petTarget, `return await window.electronAPI.openPluginPanelFromPet(${JSON.stringify(PLUGIN_ID)})`)
  const view = await waitFor('plugin panel view', async () => {
    const target = (await listTargets(debugPort)).find(isPluginView)
    if (!target) return null
    const cdp = await Cdp.connect(target.webSocketDebuggerUrl)
    const ready = await cdp.evaluate('document.querySelectorAll(".port-row").length > 0').catch(() => false)
    if (ready) return cdp
    cdp.close()
    return null
  })

  await expandAllGroups(view)
  const rowText = port => view.evaluate(`document.querySelector('.port-row[data-port="${port}"]')?.textContent ?? null`)
  const text = await waitFor('row for the test server', () => rowText(fixture.port))
  check('row shows our pid', text.includes(`pid ${process.pid}`), text)
  check('row shows a process name', /node/i.test(text), text)
  check('row shows how long ago it started', /(前|ago|現在|now)/.test(text), text)
  check('loopback row has no LAN warning', !(await view.evaluate(`!!document.querySelector('.port-row[data-port="${fixture.port}"] .warning')`)))
  check('open button present for our own loopback server', await view.evaluate(`!!document.querySelector('.port-row[data-port="${fixture.port}"] .open')`))
  const foreignOpenable = await view.evaluate(`[...document.querySelectorAll('.port-row')].filter(row => /其他使用者|Another user/.test(row.textContent) && row.querySelector('.open')).length`)
  check('rows without a pid never get an open button', foreignOpenable === 0, foreignOpenable)

  const buttonSelector = `.port-row[data-port="${fixture.port}"] .open`
  await view.evaluate(`document.querySelector(${JSON.stringify(buttonSelector)}).click()`)
  await sleep(600)
  const afterProgrammatic = await mainEval('globalThis.__agentPetsE2E.shellOpenExternalCalls.slice()')
  const statusAfter = await view.evaluate(`document.querySelector('#notice').textContent`)
  check('programmatic click (untrusted) opens nothing', afterProgrammatic.length === 0 && /(親自點|needs a click)/.test(statusAfter), `${JSON.stringify(afterProgrammatic)} status=${statusAfter}`)

  await trustedClick(view, buttonSelector)
  const opened = await waitFor('shell.openExternal call', async () => {
    const calls = await mainEval('globalThis.__agentPetsE2E.shellOpenExternalCalls.slice()')
    return calls.length > 0 ? calls : null
  }, 10_000)
  check('trusted click opens exactly http://127.0.0.1:<port>/', opened.length === 1 && opened[0] === `http://127.0.0.1:${fixture.port}/`, JSON.stringify(opened))

  await autoRefreshScenarios(view, fixture)

  const wanted = `:${second.port}`
  const notification = await waitFor('new dev server notification', async () => {
    const result = await panel('return await window.electronAPI.listPluginNotifications()')
    return result?.value?.map(record => record.item).find(item => item.pluginId === PLUGIN_ID && String(item.body).includes(wanted)) ?? null
  }, NOTIFICATION_TIMEOUT_MS)
  check('worker posted a plain-text notification for the new server', !notification.link && String(notification.body).includes(wanted), JSON.stringify({ title: notification.title, body: notification.body }))
  const notifications = await panel('return await window.electronAPI.listPluginNotifications()')
  const baselineLeak = notifications.value.map(record => record.item).filter(item => item.pluginId === PLUGIN_ID && String(item.body).includes(`:${fixture.port}`))
  check('the baseline poll did not notify about the pre-existing server', baselineLeak.length === 0, JSON.stringify(baselineLeak.map(item => item.body)))

  const rejection = await view.evaluate(`(async () => {
    const api = window.agentPetsPlugin
    const { entries } = await api.ports.list()
    try { await api.ports.openInBrowser(entries[0].id); return { resolved: true } } catch (error) {
      return { resolved: false, isError: error instanceof Error, code: error.code, message: error.message }
    }
  })()`)
  check('a panel-page rejection is an Error in the page world carrying error.code', rejection.resolved === false && rejection.isError === true && rejection.code === 'denied' && rejection.message === 'denied', JSON.stringify(rejection))

  await terminateScenarios(view)
  await phase2Scenarios(view, panel, fixture, second)
  await phase3Scenarios(view, panel)
  if (screenshotDirectory) await screenshots(view, panel)
  view.close()
  await upgradeConsentProbe(panel)
  await phase3UpgradeProbe(panel)
}

// 面板的「最後更新」是 <time datetime>；每次取得新清單時它的值會改變，取樣它就能量出面板自己的更新間隔。
async function autoRefreshScenarios(view, fixture) {
  const stamps = []
  const started = Date.now()
  while (Date.now() - started < 35_000) {
    const value = await view.evaluate(`document.querySelector('#updated time')?.dateTime ?? null`)
    if (value && value !== stamps.at(-1)) stamps.push(value)
    await sleep(200)
  }
  const gaps = stamps.slice(1).map((value, index) => Date.parse(value) - Date.parse(stamps[index]))
  check('the panel refreshes by itself about every 10 seconds',
    gaps.length >= 2 && gaps.every(gap => Math.abs(gap - PANEL_REFRESH_MS) <= REFRESH_TOLERANCE_MS), JSON.stringify(gaps))

  // 從最後一次手動操作起已超過 30 秒（id 的效期），按鈕仍必須有效，因為面板自動換了新的 id。
  await sleep(6_000)
  const before = (await mainEval('globalThis.__agentPetsE2E.shellOpenExternalCalls.slice()')).length
  await trustedClick(view, `.port-row[data-port="${fixture.port}"] .open`)
  const calls = await waitFor('open after 40 s without a manual refresh', async () => {
    const list = await mainEval('globalThis.__agentPetsE2E.shellOpenExternalCalls.slice()')
    return list.length > before ? list : null
  }, 10_000)
  check('after 40 s without a manual refresh the open button still works', calls.at(-1) === `http://127.0.0.1:${fixture.port}/`, JSON.stringify(calls.slice(before)))
}

async function terminateScenarios(view) {
  const endSelector = port => `.port-row[data-port="${port}"] .end`
  const statusText = () => view.evaluate(`document.querySelector('#notice').textContent`)
  const dialogCount = () => mainEval('globalThis.__agentPetsE2E.messageBoxCalls.length')
  // 清單每插件每 60 秒最多載入 12 次，token 效期 30 秒；所以只在上次載入超過 12 秒時才重新載入，並等到該列被換成新的元素。
  let lastLoadAt = 0
  async function refreshRow(port) {
    if (Date.now() - lastLoadAt < 12_000 && await view.evaluate(`!!document.querySelector('.port-row[data-port="${port}"] .end')`)) return
    await view.evaluate(`document.querySelector('#refresh').click(); true`)
    await sleep(9_000)
    await waitFor(`refreshed row ${port}`, () => view.evaluate(`!!document.querySelector('.port-row[data-port="${port}"] .end')`), 60_000)
      .catch(async error => fail(`${error.message}; status=${await statusText()} row=${await view.evaluate(`document.querySelector('.port-row[data-port="${port}"]')?.outerHTML ?? null`)}`))
    lastLoadAt = Date.now()
  }
  async function clickEnd(port, pattern, { reload = true } = {}) {
    if (reload) await refreshRow(port)
    await view.evaluate(`document.querySelector('#notice').textContent = ''; true`)
    await trustedClick(view, endSelector(port))
    return waitFor(`status after ending ${port}`, async () => {
      const text = await statusText()
      return pattern.test(text) ? text : null
    }, 90_000)
  }
  const CANCELLED = /(已取消|Cancelled)/
  const ENDED = /(已結束|Ended)/

  const keep = await startChildServer()
  // 清單有 5 秒快取；等過 TTL 再重新載入，才一定看得到剛啟動的子程序。
  await sleep(6_000)
  await refreshRow(keep.port)
  check('an end button is shown for our own child server', await view.evaluate(`!!document.querySelector('${endSelector(keep.port)}')`))
  const dialogsBefore = await dialogCount()
  await clickEnd(keep.port, CANCELLED)
  const dialogs = await mainEval('globalThis.__agentPetsE2E.messageBoxCalls.slice()')
  const confirmDialog = dialogs.at(-1)
  check('cancel path shows exactly one host dialog naming the port, process and pid', dialogs.length === dialogsBefore + 1 && confirmDialog.message.includes(String(keep.port)) && confirmDialog.message.includes(String(keep.pid)) && confirmDialog.message.includes('node'), JSON.stringify(confirmDialog))
  check('the confirmation dialog shows the executable path the host collected', confirmDialog.message.includes(process.execPath), confirmDialog.message)
  check('dialog buttons are [cancel, end] so the default focus is cancel', confirmDialog.buttons.length === 2, JSON.stringify(confirmDialog.buttons))
  check('cancelling leaves the server running', isAlive(keep.pid))

  const victim = await startChildServer()
  await sleep(6_000)
  await refreshRow(victim.port)
  // Windows 上不帶 /F 的 taskkill 通常結束不了主控台程式，會出現第二個強制結束確認框，所以排兩次「確認」。
  await mainEval('globalThis.__agentPetsE2E.messageBoxResponses.push(1, 1); true')
  const before = await dialogCount()
  await clickEnd(victim.port, ENDED)
  lastLoadAt = Date.now()
  await mainEval('globalThis.__agentPetsE2E.messageBoxResponses.length = 0; true')
  await Promise.race([victim.exited, sleep(15_000)])
  check('confirming ends exactly the chosen child server', !isAlive(victim.pid) && isAlive(keep.pid), `victim alive=${isAlive(victim.pid)} keep alive=${isAlive(keep.pid)}`)
  check('the driver and the app were not ended', isAlive(process.pid) && appPid !== null && isAlive(appPid))
  const used = (await dialogCount()) - before
  check('one dialog on POSIX, one or two on Windows (second one force-ends)', process.platform === 'win32' ? used >= 1 && used <= 2 : used === 1, used)

  await mainEval('globalThis.__agentPetsE2E.messageBoxResponses.length = 0; true')
  await clickEnd(keep.port, CANCELLED)
  await clickEnd(keep.port, CANCELLED)
  await clickEnd(keep.port, CANCELLED)
  const beforeLocked = await dialogCount()
  const denied = await clickEnd(keep.port, /(連續取消了 3 次|cancelled three times)/, { reload: false })
  const afterLocked = await dialogCount()
  check('after three consecutive cancels the next call is denied without a dialog', beforeLocked === afterLocked, `${beforeLocked}/${afterLocked} status=${denied}`)
  check('the locked-out call left the server running', isAlive(keep.pid))
}

// 釘選、忽略、搜尋、儲存，以及 Worker 套用面板寫入的忽略規則。
function reloadPluginView() {
  return mainEval(`(() => {
  const wc = process.mainModule.require('electron').webContents.getAllWebContents()
    .find(item => !item.isDestroyed() && item.getURL().startsWith('agent-pets://plugin/') && !item.getURL().includes('/_shared/'))
  wc.reload()
  return true
})()`)
}

// 面板每組只先顯示前 20 列；測試的 server 用高位連接埠，所以先展開全部分組。
const expandAllGroups = view => view.evaluate(`(() => {
  for (const more of document.querySelectorAll('.show-more')) if (!more.hidden && /\\d/.test(more.textContent)) more.click()
  return true
})()`)

async function storageFileWith(predicate) {
  return waitFor('storage.json on disk', () => {
    const match = fs.readdirSync(root, { recursive: true }).map(String)
      .find(file => file.replaceAll('\\', '/').endsWith(`${PLUGIN_ID}/data-local-ports/storage.json`))
    if (!match) return null
    const full = join(root, match)
    const values = JSON.parse(fs.readFileSync(full, 'utf8'))
    return predicate(values) ? { path: full.replaceAll('\\', '/'), values } : null
  }, 20_000)
}

async function phase2Scenarios(view, panel, fixture, second) {
  const ev = expression => view.evaluate(expression)
  const row = port => `.port-row[data-port="${port}"]`
  check('P2 toolbar has search, four filters and three grouping options',
    await ev(`!!document.querySelector('#search') && document.querySelectorAll('[data-filter]').length === 4 && document.querySelectorAll('#group-by [role="radio"]').length === 3`))

  await waitFor('fixture row', () => ev(`!!document.querySelector('${row(fixture.port)} .details-toggle')`), 60_000)
  await ev(`document.querySelector('${row(fixture.port)} .details-toggle').click(); document.querySelector('${row(fixture.port)} button[data-action="pin"][data-kind="port"]').click(); true`)
  await waitFor('pinned row', () => ev(`!!document.querySelector('section[data-group="pinned"] ${row(fixture.port)}')`))
  check('P2 pinning moves the row into the pinned group', true)
  const saved = await storageFileWith(values => JSON.stringify(values).includes(`"port":${fixture.port}`))
  check('P2 the pin is written to the localPorts storage directory', saved.path.includes(`/${PLUGIN_ID}/data-local-ports/`), saved.path)
  check('P2 the stored prefs carry schemaVersion 1', JSON.stringify(saved.values).includes('"schemaVersion":1'), JSON.stringify(saved.values).slice(0, 200))

  await reloadPluginView()
  await sleep(1_500)
  await expandAllGroups(view)
  await waitFor('pinned row after reload', () => ev(`!!document.querySelector('section[data-group="pinned"] ${row(fixture.port)}')`), 60_000)
  check('P2 the pin survives reopening the panel page', true)

  check('P2 ports are grouped by program by default and the system group starts collapsed',
    await ev(`(() => { const toggle = document.querySelector('section[data-group="system"] .group-toggle'); return document.querySelector('#group-by [data-value="process"]').getAttribute('aria-checked') === 'true' && (toggle === null || (toggle.getAttribute('aria-expanded') === 'false' && document.querySelector('#groups > section:last-child')?.dataset.group === 'system')) })()`))
  const pinnedToggle = 'section[data-group="pinned"] .group-toggle'
  await ev(`document.querySelector('${pinnedToggle}').click(); true`)
  check('P2 a group header collapses its rows',
    await ev(`document.querySelector('${pinnedToggle}').getAttribute('aria-expanded') === 'false' && document.querySelector('section[data-group="pinned"] .rows').hidden`))
  await storageFileWith(values => /"collapsed":\[[^\]]*"pinned"/.test(JSON.stringify(values)))
  await reloadPluginView()
  await sleep(1_500)
  await expandAllGroups(view)
  await waitFor('pinned group after reload', () => ev(`!!document.querySelector('${pinnedToggle}')`), 60_000)
  check('P2 a collapsed group stays collapsed after reopening the panel page',
    await ev(`document.querySelector('${pinnedToggle}').getAttribute('aria-expanded') === 'false'`))
  await ev(`document.querySelector('${pinnedToggle}').click(); true`)
  check('P2 the filter panel starts closed and opens from its toggle',
    await ev(`(() => { const panel = document.querySelector('#filters-panel'); const was = panel.hidden; document.querySelector('#filters-toggle').click(); return was && !panel.hidden && document.querySelector('#filters-toggle').getAttribute('aria-expanded') === 'true' })()`))

  await ev(`(() => { const s = document.querySelector('#search'); s.value = '${fixture.port}'; s.dispatchEvent(new Event('input')); return true })()`)
  await sleep(400)
  const visible = await ev(`[...document.querySelectorAll('.port-row')].map(node => node.dataset.port)`)
  check('P2 search narrows the list to the matching port', visible.length >= 1 && visible.every(port => port === String(fixture.port)), JSON.stringify(visible))
  await ev(`(() => { const s = document.querySelector('#search'); s.focus(); s.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true })()`)
  const restored = await ev(`document.querySelector('#search').value === '' && document.querySelectorAll('.port-row').length > 1`)
  check('P2 Escape clears the search', restored)

  await waitFor('second row', () => ev(`!!document.querySelector('${row(second.port)} .details-toggle')`), 60_000)
  await ev(`document.querySelector('${row(second.port)} .details-toggle').click(); document.querySelector('${row(second.port)} button[data-action="ignore"][data-kind="port"]').click(); true`)
  const ignoredState = await waitFor('ignored row hidden', () => ev(`(() => {
    if (document.querySelector('${row(second.port)}')) return null
    return { rules: [...document.querySelectorAll('#ignored-list .rule-label')].map(node => node.textContent), summary: document.querySelector('#summary').textContent, focus: document.activeElement?.id }
  })()`))
  check('P2 ignoring hides the row and lists the rule', ignoredState.rules.includes(`:${second.port}`), JSON.stringify(ignoredState))
  check('P2 focus moves to the ignore list so the user can undo', ignoredState.focus === 'ignored-summary', ignoredState.focus)
  await ev(`document.querySelector('#ignored-list button[data-action="unignore"]').click(); true`)
  await waitFor('row back after unignore', () => ev(`!!document.querySelector('${row(second.port)}')`))
  check('P2 stop ignoring brings the row back', true)

  const countSecond = async () => (await panel('return await window.electronAPI.listPluginNotifications()')).value
    .map(record => record.item).filter(item => item.pluginId === PLUGIN_ID && String(item.body).includes(`:${second.port}`)).length
  const secondBefore = await countSecond()

  const ignoredPort = await freePort()
  const stored = await ev(`(async () => {
    const api = window.agentPetsPlugin
    const current = await api.storage.get('prefs')
    const prefs = current.found ? current.value : { schemaVersion: 1, pins: [], ignores: [], view: {} }
    prefs.ignores = [...prefs.ignores, { kind: 'port', port: ${ignoredPort} }]
    await api.storage.set('prefs', prefs)
    return true
  })()`)
  check('P2 the panel page can save an ignore rule', stored === true)
  const ignoredServer = await new Promise(done => {
    const server = createHttpServer((_request, response) => response.end('ok'))
    server.listen(ignoredPort, '127.0.0.1', () => { servers.push(server); done(server) })
  })
  const control = await startServer()
  const controlItem = await waitFor('notification for the control server', async () => {
    const result = await panel('return await window.electronAPI.listPluginNotifications()')
    return result?.value?.map(record => record.item).find(item => item.pluginId === PLUGIN_ID && String(item.body).includes(`:${control.port}`)) ?? null
  }, NOTIFICATION_TIMEOUT_MS)
  const all = (await panel('return await window.electronAPI.listPluginNotifications()')).value.map(record => record.item).filter(item => item.pluginId === PLUGIN_ID)
  check('P2 the worker reads the panel-written ignore rule: the ignored server never notifies', !all.some(item => String(item.body).includes(`:${ignoredPort}`)), JSON.stringify(all.map(item => item.body)))
  check('P2 the control server notifies in Traditional Chinese', /新的本機服務/.test(controlItem.title), controlItem.title)
  check('P2 un-ignoring a running server does not notify late', (await countSecond()) === secondBefore, `${secondBefore} -> ${await countSecond()}`)
  void ignoredServer
}

async function screenshots(view, panel) {
  fs.mkdirSync(screenshotDirectory, { recursive: true })
  await view.send('Page.enable').catch(() => {})
  const shoot = async name => {
    await view.evaluate(`window.scrollTo(0, 0); true`)
    await sleep(600)
    const { data } = await view.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(join(screenshotDirectory, `${name}.png`), Buffer.from(data, 'base64'))
  }
  await view.send('Emulation.setDeviceMetricsOverride', { width: 560, height: 900, deviceScaleFactor: 1, mobile: false })
  await view.evaluate(`document.querySelector('.port-row .details-toggle')?.click(); true`)
  for (const mode of ['dark', 'light']) {
    await panel(`window.electronAPI.setPanelThemeAppearance({ mode: '${mode}', forcedColors: false }); return true`)
    await shoot(`panel-${mode}`)
  }
  await view.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 720, deviceScaleFactor: 1, mobile: false })
  await shoot('panel-360')
  const overflow = await view.evaluate(`document.scrollingElement.scrollWidth <= document.scrollingElement.clientWidth`)
  check('P2 nothing overflows horizontally at 360 px', overflow)
  await view.send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] })
  await shoot('panel-forced-colors')
  await view.send('Emulation.setEmulatedMedia', { features: [] })
  await view.send('Emulation.clearDeviceMetricsOverride')
  check('P2 screenshots saved', fs.readdirSync(screenshotDirectory).filter(name => name.endsWith('.png')).length >= 4, screenshotDirectory)
}

async function upgradeConsentProbe(panel) {
  const base = join(tmpdir(), `lpm-upgrade-${process.pid}`)
  const copy = (name, version, withStorage) => {
    const directory = join(base, name)
    fs.cpSync(pluginRoot, directory, { recursive: true })
    const manifest = JSON.parse(fs.readFileSync(join(directory, 'plugin.json'), 'utf8'))
    manifest.id = 'lpm-upgrade-probe'
    manifest.version = version
    if (!withStorage) delete manifest.permissions.storage
    fs.writeFileSync(join(directory, 'plugin.json'), JSON.stringify(manifest))
    return directory
  }
  try {
    await installProbe(panel, copy('v1', '0.1.0', false), { enable: false })
    await mainEval(`globalThis.__agentPetsE2E.dialogQueue.push(${JSON.stringify(copy('v2', '0.2.0', true))}); true`)
    const plan = await panel('return await window.electronAPI.selectPluginFolder()')
    check('P2 the 0.1.0 -> 0.2.0 update plan adds only storage and asks to reconsent',
      plan?.ok && plan.value.kind === 'update' && JSON.stringify(plan.value.addedPermissions) === '["storage"]' && plan.value.requiresReconsent === true,
      JSON.stringify(plan?.value ? { kind: plan.value.kind, added: plan.value.addedPermissions, reconsent: plan.value.requiresReconsent, signature: plan.value.signatureChange } : plan))
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
}


// 設定、釘選停止通知、徽章，以及 tray 暫停與恢復。
async function phase3Scenarios(view, panel) {
  const all = async () => (await panel('return await window.electronAPI.listPluginNotifications()')).value
    .map(record => record.item).filter(item => item.pluginId === PLUGIN_ID)
  const waitNotification = (description, predicate) => waitFor(description, async () => (await all()).find(predicate) ?? null, NOTIFICATION_TIMEOUT_MS)
  const settings = value => panel(`return await window.electronAPI.setPluginSettings(${JSON.stringify(PLUGIN_ID)}, ${JSON.stringify(value)})`)
  const base = { language: 'en-US', pollSeconds: 30, notifyNewServices: true, notifyPinnedStopped: true, badgePinnedStopped: true, badgeLan: false }

  const saved = await settings(base)
  check('P3 settings are accepted by the host', saved?.ok === true, JSON.stringify(saved))
  const english = await startServer()
  const englishItem = await waitNotification('English notification', item => String(item.body).includes(`:${english.port}`))
  check('P3 language=en-US switches the worker notification to English', englishItem.title === 'New local server', englishItem.title)

  const child = await startChildServer()
  await view.evaluate(`(async () => {
    const api = window.agentPetsPlugin
    const current = await api.storage.get('prefs')
    const prefs = current.found ? current.value : { schemaVersion: 1, pins: [], ignores: [], view: {} }
    prefs.pins = [...prefs.pins, { kind: 'port', port: ${child.port} }]
    await api.storage.set('prefs', prefs)
    return true
  })()`)
  // 等 Worker 至少輪詢一次看到它在執行，再結束它。
  await waitNotification('child server seen running', item => String(item.body).includes(`:${child.port}`))
  await sleep(35_000)
  process.kill(child.pid)
  await Promise.race([child.exited, sleep(10_000)])
  const stoppedItem = await waitNotification('pinned stopped notification', item => item.title === 'A pinned service stopped' && String(item.body).includes(`:${child.port}`))
  check('P3 a pinned server that stops sends one "pinned service stopped" notification', Boolean(stoppedItem), JSON.stringify(stoppedItem))
  const badge = await waitFor('badge', async () => {
    const badges = await panel('return await window.electronAPI.getPluginBadges()')
    const list = Array.isArray(badges) ? badges : badges?.value
    return list?.find(item => item.pluginId === PLUGIN_ID) ?? null
  })
  check('P3 the badge shows the stopped pin count', /^Off \d/.test(String(badge.text)) && badge.tone === 'warning', JSON.stringify(badge))

  const clickTray = pattern => mainEval(`(() => {
    const find = items => {
      for (const item of items ?? []) {
        if (typeof item.label === 'string' && ${pattern}.test(item.label) && typeof item.click === 'function') return item
        const nested = find(item.submenu)
        if (nested) return nested
      }
      return null
    }
    const item = find(globalThis.__agentPetsE2E.trayMenuTemplate)
    if (!item) return null
    item.click()
    return item.label
  })()`)
  const snoozeLabel = await waitFor('tray snooze item', () => clickTray('/(暫停通知 1 小時|Pause alerts for 1 hour)/'))
  check('P3 the tray menu has the snooze command and clicking it is accepted', Boolean(snoozeLabel), snoozeLabel)
  const line = await waitFor('panel snooze line', () => view.evaluate(`(() => { const node = document.querySelector('#snooze'); return node && !node.hidden ? node.textContent : null })()`))
  check('P3 the panel shows until when alerts are paused', /(通知已暫停到|Alerts are paused until)/.test(line), line)

  const silent = await startServer()
  await sleep(70_000)
  check('P3 no notification while snoozed', !(await all()).some(item => String(item.body).includes(`:${silent.port}`)))

  const resumeLabel = await clickTray('/(恢復通知|Resume alerts)/')
  check('P3 the tray resume command is accepted', Boolean(resumeLabel), resumeLabel)
  const lineAfter = await waitFor('snooze line hidden', () => view.evaluate(`document.querySelector('#snooze').hidden ? 'hidden' : null`))
  check('P3 the panel hides the snooze line after resuming', lineAfter === 'hidden')
  const loud = await startServer()
  await waitNotification('notification after resume', item => String(item.body).includes(`:${loud.port}`))
  check('P3 notifications resume, and the server started while snoozed is not backfilled', !(await all()).some(item => String(item.body).includes(`:${silent.port}`)))

  await settings({ ...base, language: 'auto', pollSeconds: 60 })
}

async function phase3UpgradeProbe(panel) {
  const base = join(tmpdir(), `lpm-p3-upgrade-${process.pid}`)
  const copy = (name, version, phase3) => {
    const directory = join(base, name)
    fs.cpSync(pluginRoot, directory, { recursive: true })
    const manifest = JSON.parse(fs.readFileSync(join(directory, 'plugin.json'), 'utf8'))
    manifest.id = 'lpm-p3-upgrade-probe'
    manifest.version = version
    if (!phase3) for (const key of ['settings', 'commands', 'tray', 'badge']) delete manifest.contributes[key]
    fs.writeFileSync(join(directory, 'plugin.json'), JSON.stringify(manifest))
    return directory
  }
  try {
    await installProbe(panel, copy('v2', '0.2.0', false), { enable: false })
    await mainEval(`globalThis.__agentPetsE2E.dialogQueue.push(${JSON.stringify(copy('v3', '0.3.0', true))}); true`)
    const plan = await panel('return await window.electronAPI.selectPluginFolder()')
    const added = plan?.value?.addedPermissions ?? []
    check('P3 the 0.2.0 -> 0.3.0 update plan adds only contributions',
      plan?.ok && plan.value.kind === 'update' && added.length > 0 && added.every(unit => unit.startsWith('contributes:')) && plan.value.requiresReconsent === true,
      JSON.stringify({ kind: plan?.value?.kind, added, reconsent: plan?.value?.requiresReconsent }))
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
}


const printLogTail = () => { console.error('--- app log tail ---'); console.error(log.split('\n').slice(-40).join('\n')) }
function teardown() {
  for (const server of servers) { try { server.close() } catch {} }
  killChildren()
  killApp()
  try { removeRoot() } catch (error) { console.error(`could not remove temp root: ${error.message}`) }
}
const watchdog = setTimeout(() => {
  console.error('E2E FAIL: watchdog fired')
  printLogTail()
  teardown()
  process.exit(1)
}, WATCHDOG_MS)

try {
  await main()
} catch (error) {
  process.exitCode = 1
  console.error(`E2E FAIL: ${error.message}`)
  printLogTail()
} finally {
  clearTimeout(watchdog)
  teardown()
}
const failed = checks.filter(item => !item.ok)
console.log(`${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) process.exitCode = 1
