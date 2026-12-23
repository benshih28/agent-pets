#!/usr/bin/env node
// 在隔離的真實 Electron 裡安裝 docs/plugins/examples/usage-card，驗證用量、額度、回合、技能與語言從主程序一路送到面板與 Worker，
// 並確認沒宣告權限的插件讀不到也收不到。
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { CdpClient, evaluateIn, listTargets } from './lib/cdp.mjs'
import { createIsolatedApp, freePort, guard, sleep } from './lib/isolated-app.mjs'

const EXAMPLE = resolve(import.meta.dirname, '..', 'docs', 'plugins', 'examples', 'usage-card')
const HOOK_PORT_BASE = 28_720
const SCAN_TIMEOUT_MS = 90_000
const checks = []
const app = createIsolatedApp()
const release = guard(() => app.close(), { watchdogMs: 240_000, onWatchdog: () => console.error('watchdog fired') })

function check(name, ok, detail = '') {
  checks.push(Boolean(ok))
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`)
}

const inspectPort = await freePort()
const debugPort = await freePort()
const run = app.start(['--offscreen', '--hook-port-base', String(HOOK_PORT_BASE), '--inspect-port', String(inspectPort), '--debug-port', String(debugPort)])
const home = join(app.root, 'home')
const isPet = target => target.type === 'page' && target.url === 'agent-pets://app/index.html'
const isPanel = target => target.type === 'page' && target.url.endsWith('index.html#panel')
const call = (filter, code) => evaluateIn(debugPort, filter, `(async () => { ${code} })()`)
const panel = code => call(isPanel, code)
const waitFor = (name, probe, timeoutMs = 30_000) => run.waitFor(name, () => Promise.resolve().then(probe).catch(() => null), { timeoutMs, intervalMs: 200 })

function writeFiles(root, files) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), content)
  }
  return root
}

async function install(directory) {
  await evaluateIn(inspectPort, () => true, `globalThis.__agentPetsE2E.dialogQueue.push(${JSON.stringify(directory)}); true`)
  const plan = await panel('return await window.electronAPI.selectPluginFolder()')
  if (!plan?.ok) throw new Error(`plan failed: ${JSON.stringify(plan)}`)
  const installed = await panel(`return await window.electronAPI.installPluginPlan(${JSON.stringify(plan.value.token)}, true, false)`)
  if (!installed?.ok) throw new Error(`install failed: ${JSON.stringify(installed)}`)
  await panel(`return await window.electronAPI.setPluginInstancePreferences(${JSON.stringify(plan.value.pluginId)}, { enabled: true })`)
  return plan.value
}

async function openView(pluginId, title = pluginId) {
  await call(isPet, `return await window.electronAPI.openPluginPanelFromPet(${JSON.stringify(pluginId)})`)
  return waitFor(`${pluginId} panel`, async () => {
    for (const target of (await listTargets(debugPort)).filter(item => item.type === 'page' && item.url.startsWith('agent-pets://plugin/'))) {
      const cdp = await CdpClient.connect(target.webSocketDebuggerUrl)
      if (await cdp.evaluate(`document.title === ${JSON.stringify(title)}`).catch(() => false)) return cdp
      cdp.close()
    }
    return null
  })
}

const manifest = (id, permissions) => JSON.stringify({
  id, name: { 'zh-TW': id, 'en-US': id }, version: '1.0.0', apiVersion: '1', author: 'e2e', entry: 'dist/main.js', permissions,
  contributes: { feed: true, panelView: { entry: 'ui/index.html', title: { 'zh-TW': id, 'en-US': id } } },
})
// 每種呼叫的結果與收到的事件都留在 log 裡，讓測試從外面讀。
const PROBE = `
const log = { calls: {}, events: [] }
const attempt = async (name, run) => { try { log.calls[name] = { ok: await run() } } catch (error) { log.calls[name] = { code: error?.code ?? String(error) } } }
export async function probe(api) {
  for (const topic of ['usage', 'quota', 'turns']) await attempt(topic + '.onChange', () => { api[topic].onChange(value => log.events.push([topic, value === undefined])); return true })
  await attempt('locale.onDidChange', () => { api.locale.onDidChange(value => log.events.push(['locale', value])); return true })
  await attempt('usage.list', () => api.usage.list({ grain: 'hour', from: Date.now() - 3_600_000, to: Date.now() + 3_600_000 }))
  await attempt('usage.invalid', () => api.usage.list({ grain: 'hour', from: 0, to: Date.now() }))
  await attempt('quota.get', () => api.quota.get())
  await attempt('turns.list', () => api.turns.list())
  await attempt('skills.list', () => api.skills.list())
  await attempt('locale.get', () => api.locale.get())
  return log
}
`
const probePlugin = (id, permissions) => writeFiles(join(app.root, 'probes', id), {
  'plugin.json': manifest(id, permissions),
  // Worker 沒有視窗可讀，所以把紀錄當成訊息送給面板。
  'dist/main.js': `${PROBE.replace('export ', '')}
export default { async activate(api) { const log = await probe(api); api.ui.onMessage(ask => { void api.ui.postMessage({ ask, log }) }) } }`,
  'ui/index.html': `<!doctype html><title>${id}</title><script type="module" src="./panel.js"></script>`,
  'ui/probe.js': PROBE,
  'ui/panel.js': `import { probe } from './probe.js'
const api = window.agentPetsPlugin
api.ui.onMessage(answer => { window.workerAnswer = answer })
window.askWorker = ask => api.ui.postMessage(ask)
window.panelLog = await probe(api)`,
})

// Worker 開始監聽之前送到的訊息會被丟掉（不排隊），所以重問到有回答；編號避免把上一次的回答當成這一次的。
let asks = 0
const workerLog = view => {
  const ask = asks += 1
  return waitFor('worker log', () => view.evaluate(`window.workerAnswer?.ask === ${ask} ? window.workerAnswer.log : (window.askWorker(${ask}).catch(() => {}), null)`))
}
const eventsOf = (log, topic) => log.events.filter(([name]) => name === topic)

async function sendTurn(sessionId) {
  const token = readFileSync(join(home, '.desktop-pet', 'event-token'), 'utf8').trim()
  for (const [state, originalEvent] of [['thinking', 'UserPromptSubmit'], ['success', 'Stop']]) {
    const response = await fetch(`http://127.0.0.1:${HOOK_PORT_BASE}/v1/events`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-pets-token': token },
      body: JSON.stringify({ source: 'claude', sessionId, state, originalEvent, timestamp: Date.now() }),
    })
    if (!response.ok) throw new Error(`event refused: ${response.status} ${await response.text()}`)
  }
}

// proxy 管不到 DNS 查詢；頁面能把資料編進主機名送出去的三條路都要真的走一次，再看網路程序的紀錄。
async function checkNoDns(view) {
  const file = join(app.root, 'net-log.json')
  const main = code => evaluateIn(inspectPort, () => true, `(async () => { const { netLog, session } = process.mainModule.require('electron'); ${code} })()`)
  await main(`await netLog.startLogging(${JSON.stringify(file)}, { captureMode: 'everything' })`)
  // 對照：真的查了 DNS 的話，記錄裡看得到主機名。
  await main("await session.defaultSession.resolveHost('control.test').catch(() => {})")
  await view.evaluate(`(async () => {
    const frame = document.body.appendChild(document.createElement('iframe'))
    for (const [target, name] of [[document, 'page'], [frame.contentDocument, 'frame']]) {
      for (const host of [name + '.leak.test', name + '-leak.local']) target.head.append(Object.assign(target.createElement('link'), { rel: 'dns-prefetch', href: '//' + host }))
    }
    await new Promise(resolve => setTimeout(resolve, 1_000))
  })()`)
  // Chromium 可能因為 WebRTC 直接關掉這個頁面，所以放最後，也不等它回答。
  void view.evaluate(`(async () => {
    const caller = new RTCPeerConnection({ iceServers: [{ urls: ['turn:turn.leak.test?transport=tcp', 'stun:stun.leak.test'], username: 'a', credential: 'b' }] })
    const callee = new RTCPeerConnection()
    caller.createDataChannel('x')
    await caller.setLocalDescription()
    await callee.setRemoteDescription(caller.localDescription)
    await callee.setLocalDescription(await callee.createAnswer())
    await caller.setRemoteDescription(callee.localDescription)
    await caller.addIceCandidate({ candidate: 'candidate:1 1 udp 2122260223 candidate.leak.test 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 })
  })()`).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 2_000))
  await main('await netLog.stopLogging()')
  const { constants, events } = JSON.parse(readFileSync(file, 'utf8'))
  const dnsTypes = new Set(Object.entries(constants.logEventTypes).filter(([name]) => /^(DNS_|HOST_RESOLVER)/.test(name)).map(([, type]) => type))
  const lookups = events.filter(event => dnsTypes.has(event.type)).map(event => JSON.stringify(event.params ?? {}))
  const leaked = lookups.filter(params => /leak\.(test|local)/.test(params))
  check('a panel cannot send data out inside a DNS lookup', leaked.length === 0 && lookups.some(params => params.includes('control.test')), leaked.length ? leaked.slice(0, 4).join(' ') : `${lookups.length} resolver events`)
}

async function main() {
  await run.ready({ timeoutMs: 40_000 })
  await waitFor('pet window', () => call(isPet, 'return typeof window.electronAPI?.togglePanel === "function"'))
  await call(isPet, 'window.electronAPI.openPanel(); return true')
  await waitFor('panel window', () => panel('return typeof window.electronAPI?.selectPluginFolder === "function"'))
  await panel('return await window.electronAPI.setPluginGlobalPreferences({ pluginsEnabled: true, developerMode: true })')

  const example = await install(EXAMPLE)
  check('the example has no way to send data out, so no notice is needed', example.dataEgress === undefined)
  await install(probePlugin('probe-all', { usage: true, quota: true, turns: true }))
  await install(probePlugin('probe-none', {}))
  writeFiles(home, {
    '.claude/skills/folder-name/SKILL.md': '---\nname: file-name\ndescription: for: everyone\n---\nBODY-TEXT\n',
    '.agents/skills/broken/SKILL.md': '---\nname: [\n---\n',
  })
  await install(probePlugin('probe-skills', { skills: true }))

  const online = writeFiles(join(app.root, 'probes', 'online'), {
    'plugin.json': manifest('probe-online', { usage: true, network: { hosts: ['api.example.com'] } }),
    'dist/main.js': 'export default { activate() {} }', 'ui/index.html': '<!doctype html>',
  })
  await evaluateIn(inspectPort, () => true, `globalThis.__agentPetsE2E.dialogQueue.push(${JSON.stringify(online)}); true`)
  const onlinePlan = await panel('return await window.electronAPI.selectPluginFolder()')
  check('readable data with a site is reported before install', JSON.stringify(onlinePlan.value?.dataEgress) === '{"data":["usage"],"hosts":["api.example.com"],"anySite":false}', JSON.stringify(onlinePlan.value?.dataEgress))

  const none = await openView('probe-none')
  const refused = await waitFor('panel without permissions', () => none.evaluate('window.panelLog'))
  for (const [side, log] of [['panel', refused], ['worker', await workerLog(none)]]) {
    check(`${side} without permissions is refused every reading`, ['usage.list', 'quota.get', 'turns.list', 'skills.list'].every(name => log.calls[name].code === 'not_permitted'), JSON.stringify(log.calls))
    check(`${side} without permissions still knows the locale`, typeof log.calls['locale.get'].ok === 'string')
  }
  none.close()

  const skills = await openView('probe-skills')
  const expected = {
    skills: [{ name: 'file-name', description: 'for: everyone', locations: [{ directory: '~/.claude/skills', path: 'folder-name', agents: [{ agent: 'opencode', name: 'file-name' }, { agent: 'claude', name: 'folder-name' }] }] }],
    unread: [{ directory: '~/.agents/skills', path: 'broken' }], truncated: false,
  }
  const skillPanel = await waitFor('panel with the skills permission', () => skills.evaluate('window.panelLog'))
  for (const [side, log] of [['panel', skillPanel], ['worker', await workerLog(skills)]]) {
    check(`${side} lists the installed skills and nothing else`, isDeepStrictEqual(log.calls['skills.list'].ok, expected) && log.calls['usage.list'].code === 'not_permitted', JSON.stringify(log.calls['skills.list']))
  }
  await checkNoDns(skills)
  skills.close()

  const all = await openView('probe-all')
  const first = await waitFor('panel with permissions', () => all.evaluate('window.panelLog'))
  for (const [side, log] of [['panel', first], ['worker', await workerLog(all)]]) {
    check(`${side} reads all four`, ['usage.list', 'quota.get', 'turns.list', 'locale.get'].every(name => log.calls[name].ok !== undefined), JSON.stringify(log.calls))
    check(`${side} gets invalid_request for a range that is too long`, log.calls['usage.invalid'].code === 'invalid_request')
  }

  // 只在收到通知時重讀：讀得到就證明通知在資料寫入之後才到。
  await all.evaluate(`{
    const { turns, usage } = window.agentPetsPlugin
    window.latest = {}
    turns.onChange(async () => { window.latest.turns = await turns.list() })
    usage.onChange(async () => { window.latest.usage = await usage.list({ grain: 'hour', from: Date.now() - 7_200_000, to: Date.now() + 3_600_000 }) })
  } true`)
  const secret = `secret-${randomUUID()}`
  await sendTurn(secret)
  writeFiles(join(home, '.claude', 'projects', 'secret-project'), {
    [`${secret}.jsonl`]: `${JSON.stringify({
      type: 'assistant', timestamp: new Date().toISOString(), sessionId: secret, cwd: join(home, 'secret-project'),
      message: { id: 'message-1', model: 'claude-opus-4-5', usage: { input_tokens: 1_200, output_tokens: 34 } },
    })}\n`,
  })
  const reread = await waitFor('the new turn and usage to be read after a change event', async () => {
    const latest = await all.evaluate('window.latest')
    return latest.turns?.rows.length && latest.usage?.rows.length ? latest : null
  }, SCAN_TIMEOUT_MS)
  const worker = await workerLog(all)
  check('worker is told about the new turn and the new usage', eventsOf(worker, 'turns').length > 0 && eventsOf(worker, 'usage').length > 0, JSON.stringify(worker.events))
  check('change events carry no data', [...worker.events, ...(await all.evaluate('window.panelLog')).events].every(([topic, empty]) => topic === 'locale' || empty === true))
  check('the turn is readable after its event', reread.turns.rows.length === 1 && reread.turns.rows[0].outcome === 'success' && reread.turns.rows[0].agent === 'claude', JSON.stringify(reread.turns))
  check('the usage is readable after its event', reread.usage.rows.length === 1 && reread.usage.rows[0].input === 1_200 && reread.usage.rows[0].model === 'claude-opus-4-5', JSON.stringify(reread.usage))
  check('no session id, path or project name comes through', !JSON.stringify(reread).includes('secret'))

  const before = worker.calls['locale.get'].ok
  const next = before === 'en-US' ? 'zh-TW' : 'en-US'
  await panel(`return await window.electronAPI.setDesktopPreferences({ locale: ${JSON.stringify(next)} })`)
  await waitFor('locale event', async () => eventsOf(await all.evaluate('window.panelLog'), 'locale').some(([, value]) => value === next))
  check('panel and worker are told about the new locale', eventsOf(await workerLog(all), 'locale').some(([, value]) => value === next), next)
  all.close()

  const quiet = await openView('probe-none')
  const silent = await workerLog(quiet)
  check('a worker without permissions received nothing but the locale', silent.events.every(([topic]) => topic === 'locale'), JSON.stringify(silent.events))
  quiet.close()

  const card = await openView('usage-card', 'Usage card')
  await sleep(1_000)
  const shown = await card.evaluate('document.body.innerText')
  check('the example shows the usage and the turn', /1,234/.test(shown) && /claude · (Done|完成)/.test(shown), shown.replace(/\n+/g, ' | '))
  if (process.argv.includes('--screenshot')) {
    const { data } = await card.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(process.argv[process.argv.indexOf('--screenshot') + 1], Buffer.from(data, 'base64'))
  }
  card.close()
}

let failure = null
try { await main() } catch (error) { failure = error }
if (failure) console.error(`${failure.stack}\n${run.logTail(40)}`)
release()
app.close()
const failed = checks.filter(ok => !ok).length
console.log(`${checks.length - failed}/${checks.length} checks passed`)
process.exit(failure || failed || checks.length === 0 ? 1 : 0)
