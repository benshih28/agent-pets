/* global Buffer, console, process */
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, renameSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { CdpClient, evaluateIn, listTargets } from '../scripts/lib/cdp.mjs'
import { createIsolatedApp, freePort, guard, sleep } from '../scripts/lib/isolated-app.mjs'
import { pluginStorageDirectoryName } from '../electron/plugin-storage-directory.ts'
import { packPlugin } from './pack.mjs'

const { values: { screenshots } } = parseArgs({ options: { screenshots: { type: 'string' } } })
const app = createIsolatedApp()
const releaseGuard = guard(() => app.close(), { watchdogMs: 120_000 })
const [inspectPort, debugPort] = await Promise.all([freePort(), freePort()])
const run = app.start(['--offscreen', '--hook-port-base', '28738', '--inspect-port', String(inspectPort), '--debug-port', String(debugPort)])
const isPet = t => t.type === 'page' && t.url === 'agent-pets://app/index.html'
const isPanel = t => t.type === 'page' && t.url.endsWith('index.html#panel')
const call = (filter, body) => evaluateIn(debugPort, filter, `(async () => { ${body} })()`)
const panel = body => call(isPanel, body)
const wait = (label, probe) => run.waitFor(label, () => Promise.resolve().then(probe).catch(() => null), { timeoutMs: 25_000 })

const checks = []
let view

function check(label, ok) {
  assert.ok(ok, label)
  checks.push(label)
  console.log(`PASS ${label}`)
}

function fixture(path, body) {
  const file = join(app.root, 'home', path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body)
  return file
}

const skill = (name, description) => `---\nname: ${name}\ndescription: ${description}\n---\n\nFixture body\n`
const click = selector => view.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`)
const text = selector => view.evaluate(`document.querySelector(${JSON.stringify(selector)}).textContent`)
const names = () => view.evaluate('Array.from(document.querySelectorAll("#list .name"), item => item.textContent)')
const setLanguage = locale => panel(`return await window.electronAPI.setDesktopPreferences({locale:${JSON.stringify(locale)}})`)

const setField = (selector, value, event) => view.evaluate(`(() => {
  const field = document.querySelector(${JSON.stringify(selector)})
  field.value = ${JSON.stringify(value)}
  field.dispatchEvent(new Event(${JSON.stringify(event)}))
})()`)

async function pressKey(key, code, windowsVirtualKeyCode) {
  const event = { key, code, windowsVirtualKeyCode }
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : ''
  await view.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', text, ...event })
  await view.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
}

async function clickAt(selector) {
  const point = await view.evaluate(`(() => {
    const { x, y, width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()
    return { x: x + width / 2, y: y + height / 2 }
  })()`)
  await view.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point })
  await view.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point })
}

async function checkLayout(width, mode, screenshot = `groups-${mode}`) {
  await panel(`return await window.electronAPI.setPanelThemeAppearance({mode:${JSON.stringify(mode)}, forcedColors:false})`)
  await view.send('Emulation.setDeviceMetricsOverride', { width, height: 790, deviceScaleFactor: 1, mobile: false })
  await sleep(220)
  check(`${width}px ${mode} layout has no horizontal overflow`, await view.evaluate('document.documentElement.scrollWidth <= innerWidth'))
  if (await view.evaluate('document.querySelector("#visibility").matches(":popover-open")')) {
    check(`${width}px ${mode} visibility menu fits below its trigger`, await view.evaluate(`(() => {
      const menu = document.querySelector('#visibility').getBoundingClientRect()
      const trigger = document.querySelector('#visibility-toggle').getBoundingClientRect()
      return menu.width > 0 && menu.left >= 0 && menu.right <= innerWidth && menu.bottom <= innerHeight
        && menu.top >= trigger.bottom && Math.abs(menu.right - trigger.right) <= 1
    })()`))
  }
  if (screenshots) {
    mkdirSync(screenshots, { recursive: true })
    const { data } = await view.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(screenshots, `${screenshot}.png`), Buffer.from(data, 'base64'))
  }
  await view.send('Emulation.clearDeviceMetricsOverride')
}

async function selectFile(file) {
  const { root } = await view.send('DOM.getDocument')
  const { nodeId } = await view.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#document' })
  await view.send('DOM.setFileInputFiles', { nodeId, files: [file] })
}

async function install() {
  const keyPath = join(app.root, 'test-key.pem')
  const { privateKey } = generateKeyPairSync('ed25519')
  writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  const archive = await packPlugin({ keyPath, outDirectory: join(app.root, 'packages') })

  await panel('return await window.electronAPI.setPluginGlobalPreferences({ pluginsEnabled: true, developerMode: false })')
  await setLanguage('zh-TW')
  await evaluateIn(inspectPort, () => true, `globalThis.__agentPetsE2E.dialogQueue.push(${JSON.stringify(archive.outputPath)}); true`)
  const plan = await panel('return await window.electronAPI.selectPluginArchive()')
  check('the signed archive produces a valid install plan with the expected fingerprint',
    plan?.ok && plan.value.version === archive.version && plan.value.signatureStatus === 'valid'
    && plan.value.signatureFingerprint === archive.fingerprint)
  check('the install plan declares only skill and storage permissions',
    plan.value.permissions.skills === true && plan.value.permissions.storage === true
    && Object.keys(plan.value.permissions).length === 2)

  const installed = await panel(`return await window.electronAPI.installPluginPlan(${JSON.stringify(plan.value.token)}, true, false)`)
  check('install succeeds', installed?.ok)
  const enabled = await panel('return await window.electronAPI.setPluginInstancePreferences("skill-manager", { enabled: true })')
  check('plugin can be enabled', enabled?.ok)
  await wait('plugin worker enabled', () => panel('return (await window.electronAPI.getPluginPanelSnapshot())?.value?.plugins?.some(p => p.id === "skill-manager" && p.status === "enabled")'))
}

async function openPanel() {
  await call(isPet, 'return await window.electronAPI.openPluginPanelFromPet("skill-manager")')
  return wait('Skill Manager panel', async () => {
    for (const target of (await listTargets(debugPort)).filter(t => t.type === 'page' && t.url.includes('/ui/index.html'))) {
      const cdp = await CdpClient.connect(target.webSocketDebuggerUrl)
      if (await cdp.evaluate('document.title === "AI Skill Manager" && !!document.querySelector("#host-mode")').catch(() => false)) return cdp
      cdp.close()
    }
    return null
  })
}

async function closePanel() {
  await panel('document.querySelector(".plugin-panel-view-back").click(); return true')
  view.close()
  view = null
  await wait('Skill Manager panel closes', async () => !(await listTargets(debugPort)).some(
    target => target.type === 'page' && target.url.includes('/ui/index.html'),
  ))
}

async function checkStorageRecovery(manualFile) {
  const storageDir = pluginStorageDirectoryName({ permissions: { skills: true } })
  const storageFile = join(app.root, 'ud', 'plugins', 'skill-manager', storageDir, 'storage.json')
  const savedFile = storageFile + '.saved'
  mkdirSync(storageFile, { recursive: true })
  writeFileSync(savedFile, JSON.stringify({
    'catalog-codex': [
      { name: 'old1', description: 'Saved before opening the panel', folder: '', importKind: 'individual' },
      { name: 'old2', description: 'Saved before opening the panel', folder: '', importKind: 'individual' },
    ],
    'catalog-claude': [{ name: 'invalid', description: '', folder: '', importKind: 'unknown' }],
    'hidden-ai-tools': ['gemini', 'claude'],
  }))

  view = await openPanel()
  await wait('visibility preferences cannot be read at startup', async () => (await text('#visibility-status')).includes('無法讀取'))
  await click('#manual-mode')
  await wait('manual catalogs cannot be restored at startup', async () => (await text('#status')).includes('暫時無法讀取')
    && await view.evaluate('!document.body.hasAttribute("aria-busy")'))
  await click('#import')
  await selectFile(manualFile)
  await wait('manual save blocked while storage is unreadable', async () => (await text('#status')).includes('這次變更未儲存'))
  check('an unreadable saved catalog blocks manual import', (await names()).length === 0)

  await click('#host-mode')
  await click('#visibility-toggle')
  await click('#visibility input[value=opencode]')
  await wait('visibility save blocked while storage is unreadable', async () => (await text('#visibility-status')).includes('這次變更未儲存'))
  check('unreadable visibility preferences surface a save error', (await text('#visibility-count')) === '3/4')
  for (const checked of [false, true]) {
    await view.evaluate('document.querySelector("#visibility-status").textContent = ""')
    await click('#visibility input[value=claude]')
    await wait(`Claude visibility toggle (${checked}) blocked before storage recovers`, async () =>
      (await text('#visibility-status')).includes('這次變更未儲存'))
  }

  rmdirSync(storageFile)
  renameSync(savedFile, storageFile)
  await click('#visibility input[value=codex]')
  await wait('visibility preferences merged after storage recovers', () => view.evaluate(`
    window.agentPetsPlugin.storage.get('hidden-ai-tools').then(({ value }) => value?.slice().sort().join() === 'codex,gemini,opencode')
  `))
  check('visibility recovery preserves untouched preferences and applies checkbox changes', await view.evaluate(
    'document.querySelector("#visibility input[value=claude]").checked && !document.querySelector("#visibility input[value=gemini]").checked',
  ))

  await click('#manual-mode')
  await click('#import')
  await selectFile(manualFile)
  await wait('manual import merged after storage recovers', async () => (await names()).join() === 'manual-example,old1,old2')
  check('manual import preserves existing records after a failed startup read', await view.evaluate(`
    window.agentPetsPlugin.storage.get('catalog-codex').then(({ value }) => value.map(entry => entry.name).sort().join() === 'manual-example,old1,old2')
  `))
  await click('#import')
  await setField('#destination', 'claude', 'change')
  await selectFile(manualFile)
  await wait('manual catalog reports invalid saved data', async () => (await text('#status')).includes('格式有誤'))
  check('invalid catalog contents are preserved and identified separately from read errors', await view.evaluate(`
    window.agentPetsPlugin.storage.get('catalog-claude').then(({ value }) => value.length === 1 && value[0].importKind === 'unknown')
  `))
  await view.evaluate(`
    Promise.all([
      window.agentPetsPlugin.storage.remove('catalog-codex'),
      window.agentPetsPlugin.storage.remove('catalog-claude'),
      window.agentPetsPlugin.storage.set('hidden-ai-tools', { invalid: true }),
    ])
  `)
  await closePanel()

  view = await openPanel()
  await wait('visibility preferences report invalid saved data', async () => (await text('#visibility-status')).includes('格式有誤'))
  await click('#visibility-toggle')
  await view.evaluate('document.querySelector("#visibility-status").textContent = ""')
  await click('#visibility input[value=opencode]')
  await wait('invalid preferences block saving', async () => (await text('#visibility-status')).includes('格式有誤'))
  check('invalid preferences are preserved and identified separately from read errors', await view.evaluate(`
    window.agentPetsPlugin.storage.get('hidden-ai-tools').then(({ value }) => value.invalid === true)
  `))
  await view.evaluate('window.agentPetsPlugin.storage.remove("hidden-ai-tools")')
  await closePanel()
}

let failed = false
try {
  await run.ready({ timeoutMs: 40_000 })
  fixture('.agents/skills/release-notes/SKILL.md', skill('release-notes', '整理發布摘要，依影響範圍列出重要變更。'))
  fixture('.claude/skills/api-review/SKILL.md', skill('api-review', '核對接口命名、回應格式與錯誤處理。'))
  fixture('.codex/skills/release-notes/SKILL.md', skill('release-notes', '從目前分支產生提交摘要與變更紀錄。'))
  fixture('.gemini/skills/doc-search/SKILL.md', skill('doc-search', '搜尋專案文件並整理相關段落。'))
  fixture('.config/opencode/skills/layout-review/SKILL.md', skill('layout-review', '檢查窄版配置、字級和對比。'))
  fixture('.codex/skills/legacy-notes/SKILL.md', '---\nname: legacy-notes\n---\n')
  const manual = fixture('manual-example/SKILL.md', skill('manual-example', 'Selected by the user'))
  const wrongFile = fixture('manual-example/README.md', 'Not a skill')
  await wait('pet window', () => call(isPet, 'return typeof window.electronAPI?.openPanel === "function"'))
  await call(isPet, 'window.electronAPI.openPanel(); return true')
  await wait('main panel', () => panel('return typeof window.electronAPI?.selectPluginArchive === "function"'))
  await install()
  await checkStorageRecovery(manual)

  view = await openPanel()
  await wait('automatic host inventory', async () => (await names()).includes('release-notes'))
  check('host inventory is the default and offers refresh', await view.evaluate(
    'document.querySelector("#host-mode").getAttribute("aria-pressed") === "true" && !document.querySelector("#refresh").hidden',
  ))
  check('shared, individual and unclassified host groups have separate counts',
    await text('#group-host-multi .group-count') === '2'
    && await text('#group-host-codex .group-count') === '1'
    && await text('#group-host-unclassified .group-count') === '1')
  check('both same-name copies show different locations without duplicate shared rows', await view.evaluate(`(() => {
    const matches = Array.from(document.querySelectorAll('#list .summary')).filter(row => row.querySelector('.name').textContent === 'release-notes')
    return matches.length === 2 && new Set(matches.map(row => row.querySelector('.location-path').textContent)).size === 2
  })()`))
  await setField('#source', 'codex', 'change')
  check('AI filter retains shared and dedicated categories', (await names()).join(',') === 'release-notes,release-notes')
  await setField('#search', '~/.codex/skills/release-notes', 'input')
  check('location search hides empty categories and updates counts', await view.evaluate(
    'document.querySelectorAll("#list .skill-group").length === 1 && !!document.querySelector("#group-host-codex")',
  ))
  await setField('#source', '', 'change')
  await setField('#search', '', 'input')
  await checkLayout(820, 'light')
  await checkLayout(360, 'dark')

  const openCode = '#visibility input[value="opencode"]'
  await setField('#source', 'opencode', 'change')
  await view.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await view.evaluate('document.querySelector("#visibility-toggle").focus()')
  await pressKey('Enter', 'Enter', 13)
  check('the keyboard opens the visibility menu with all four tools selected', await view.evaluate(
    'document.querySelector("#visibility").matches(":popover-open") && document.querySelectorAll("#visibility input:checked").length === 4',
  ))
  await pressKey('Tab', 'Tab', 9)
  check('Tab from the open menu trigger reaches the first checkbox', await view.evaluate(
    'document.activeElement.matches("#visibility input[value=codex]")',
  ))
  await view.evaluate(`document.querySelector(${JSON.stringify(openCode)}).focus()`)
  await pressKey(' ', 'Space', 32)
  check('hiding OpenCode clears its active filter and moves api-review into Claude Code', await view.evaluate(
    'document.querySelector("#source").value === "" && !document.querySelector("#source option[value=opencode]")'
    + ' && !document.querySelector("#group-host-opencode")'
    + ' && document.querySelector("#group-host-claude .name")?.textContent === "api-review"'
    + ' && document.querySelector("#group-host-multi .group-count")?.textContent === "1"'
    + ' && document.querySelector("#group-host-multi .name")?.textContent === "release-notes"',
  ))
  const filteredHostNames = await names()
  await pressKey('Escape', 'Escape', 27)
  check('Escape closes the visibility menu and returns focus to the trigger', await view.evaluate(
    '!document.querySelector("#visibility").matches(":popover-open") && document.activeElement.id === "visibility-toggle"',
  ))
  await clickAt('#visibility-toggle')
  check('clicking the toolbar button opens the visibility menu', await view.evaluate(
    'document.querySelector("#visibility").matches(":popover-open")',
  ))
  await checkLayout(820, 'light', 'visibility-light')
  await checkLayout(360, 'dark', 'visibility-dark')
  await clickAt('.search')
  check('clicking the search field dismisses the menu', await view.evaluate(
    '!document.querySelector("#visibility").matches(":popover-open")',
  ))
  await click('#group-host-claude .summary')
  await click('#group-host-multi .summary')
  check('regrouped and shared skills drop OpenCode labels in rows and location details', await view.evaluate(
    '!document.querySelector("#list").textContent.includes("OpenCode")'
    + ' && document.querySelector("#group-host-claude .expanded .places").textContent.includes("Claude Code")'
    + ' && document.querySelector("#group-host-multi .expanded .places").textContent.includes("Gemini CLI")',
  ))
  await click('#group-host-claude .summary')
  await click('#group-host-multi .summary')
  const hiddenTools = () => view.evaluate('window.agentPetsPlugin.storage.get("hidden-ai-tools").then(result => result.value)')
  await wait('OpenCode visibility saved', async () => (await hiddenTools())?.join() === 'opencode')

  await click('#manual-mode')
  check('manual catalog starts separately and offers file selection', (await names()).length === 0
    && await view.evaluate('!document.querySelector("#import").hidden && document.querySelector("#refresh").hidden'))
  check('host visibility leaves manual source choices available', await view.evaluate(
    'document.querySelector("#visibility-toggle").hidden && !document.querySelector("#visibility").matches(":popover-open")'
    + ' && !!document.querySelector("#source option[value=opencode]")',
  ))
  await click('#import')
  await selectFile(manual)
  await wait('manual file visible', async () => (await names()).join(',') === 'manual-example')
  check('manual skill shows under its selected source', await text('#group-manual-codex .group-name') === 'Codex')
  await click('#host-mode')
  check('manual records do not enter the host inventory', (await names()).join(',') === filteredHostNames.join(','))
  await click('#manual-mode')
  check('manual record is retained when switching lists', (await names()).join(',') === 'manual-example')

  await click('#list .summary')
  await click('#list .forget')
  await wait('Chinese removal notice', async () => (await text('#status')).includes('已移出清單'))
  await setLanguage('en-US')
  await wait('English removal notice', async () => (await text('#status')).includes('Removed from the list'))
  check('language switch translates an existing manual success notice and keeps the manual list selected',
    (await text('#manual-mode')) === 'Manual catalog' && await view.evaluate('!document.querySelector("#host-mode").matches("[aria-pressed=true]")'))
  check('language switch updates the visibility control and group guidance',
    await text('#visibility-label') === 'Visible AI tools' && (await text('#visibility-note')).includes('Groups follow your selection.'))

  await click('#import')
  await selectFile(wrongFile)
  await wait('English error notice', async () => (await text('#status')).includes('Select a file named SKILL.md.'))
  await setLanguage('zh-TW')
  await wait('Chinese error notice', async () => (await text('#status')).includes('請選取名為 SKILL.md 的檔案'))
  check('language switch translates the existing error and keeps error styling', await view.evaluate(
    'document.querySelector("#status").classList.contains("error") && document.documentElement.lang === "zh-Hant"',
  ))

  await closePanel()
  view = await openPanel()
  await wait('inventory after reopening', async () => (await names()).includes('release-notes'))
  check('reopening restores the hidden tool and its corresponding groups', await view.evaluate(
    '!document.querySelector("#visibility input[value=opencode]").checked && !document.querySelector("#group-host-opencode")'
    + ' && document.querySelector("#group-host-claude .name")?.textContent === "api-review"'
    + ' && document.querySelector("#group-host-multi .group-count")?.textContent === "1"',
  ))
  await click('#visibility-toggle')
  for (const id of ['codex', 'claude', 'gemini']) await click(`#visibility input[value="${id}"]`)
  check('deselecting every tool keeps only the originally unlabelled group',
    (await names()).join(',') === 'legacy-notes' && await view.evaluate(
      'document.querySelectorAll("#list .skill-group").length === 1 && !!document.querySelector("#group-host-unclassified")',
    ))
  await click(openCode)
  check('with only OpenCode selected its formerly shared skills join its dedicated group', await view.evaluate(
    'document.querySelector("#group-host-opencode .group-count")?.textContent === "3" && !document.querySelector("#group-host-multi")',
  ))
  for (const id of ['codex', 'claude', 'gemini']) await click(`#visibility input[value="${id}"]`)
  check('reselecting every tool restores the original shared groups', await view.evaluate(
    'document.querySelector("#group-host-multi .group-count")?.textContent === "2"'
    + ' && document.querySelector("#group-host-opencode .group-count")?.textContent === "1"',
  ))
  await wait('restored visibility saved', async () => (await hiddenTools())?.length === 0)
  await click('#visibility-toggle')

  for (let index = 0; index < 61; index++) {
    fixture(`.codex/skills/sample-${index}/SKILL.md`, skill(`sample-${index}`, 'Additional skill'))
  }
  await click('#refresh')
  await wait('first page of grouped results', async () => (await names()).length === 60)
  await click('#list .summary')
  await click('#more')
  check('show more extends existing groups and keeps open details', await view.evaluate(
    '!!document.querySelector("#group-host-gemini") && !!document.querySelector("#group-host-multi .expanded") && document.querySelectorAll("#group-host-codex").length === 1',
  ))

  const linkedSkill = fixture('.agents/skills/linked-review/SKILL.md', skill('linked-review', 'A skill with two locations'))
  symlinkSync(dirname(linkedSkill), join(app.root, 'home', '.claude', 'skills', 'linked-review'), process.platform === 'win32' ? 'junction' : 'dir')
  await click('#refresh')
  const sharedReview = '#group-host-multi .summary[title="linked-review"]'
  await wait('linked skill appears with two locations', () => view.evaluate(
    `document.querySelector(${JSON.stringify(sharedReview + ' .location-more')})?.hidden === false`,
  ))
  await setField('#source', 'claude', 'change')
  check('the Claude dropdown keeps the original location for shared skills',
    await text(sharedReview + ' .location-path') === '~/.agents/skills/linked-review')
  await setField('#source', '', 'change')

  await click('#visibility-toggle')
  for (const id of ['codex', 'gemini', 'opencode']) await click(`#visibility input[value="${id}"]`)
  check('Claude-only visibility prefers the Claude location for a linked skill',
    await text('#group-host-claude .summary[title="linked-review"] .location-path') === '~/.claude/skills/linked-review')
} catch (error) {
  failed = true
  console.error(error.stack, run.logTail(24))
} finally {
  view?.close()
  releaseGuard()
  app.close()
}
console.log(`${checks.length} panel checks passed`)
process.exit(failed ? 1 : 0)
