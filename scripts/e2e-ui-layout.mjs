#!/usr/bin/env node
// 只有真實版面與 DOM 才看得出來的回歸：對話框關閉後切換頁面，以及權限泡泡在空間不足時仍看得到指令。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zipSync } from 'fflate'
import { connectTarget, evaluateIn } from './lib/cdp.mjs'
import { createIsolatedApp, freePort, guard, sleep } from './lib/isolated-app.mjs'

const { DEPLOY_DIR_NAME, DEPLOY_FILES, LOCAL_WIRE_HEADERS, LOCAL_WIRE_HOST, LOCAL_WIRE_PATHS } =
  await import(pathToFileURL(resolve(import.meta.dirname, '..', 'shared/types/local-wire.ts')).href)

const HOOK_PORT_BASE = 28_830
const CLICK_GUARD_MS = 400
const HTML_LANG = { 'zh-TW': 'zh-TW', 'en-US': 'en' }
const checks = []
const app = createIsolatedApp()
const release = guard(() => app.close(), { watchdogMs: 120_000, onWatchdog: () => console.error('watchdog fired') })
const debugPort = await freePort()
const inspectPort = await freePort()
const run = app.start(['--offscreen', '--hook-port-base', String(HOOK_PORT_BASE), '--inspect-port', String(inspectPort), '--debug-port', String(debugPort)])
const isPet = target => target.type === 'page' && target.url === 'agent-pets://app/index.html'
const isPanel = target => target.type === 'page' && target.url.endsWith('index.html#panel')
const waitFor = (name, probe) => run.waitFor(name, () => Promise.resolve().then(probe).catch(() => null), { timeoutMs: 8_000 })

function check(name, ok, detail = '') {
  checks.push(Boolean(ok))
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`)
}

const KEY_CODES = { Enter: ['Enter', 13], Escape: ['Escape', 27], y: ['KeyY', 89] }

async function pressKey(page, key) {
  const [code, windowsVirtualKeyCode] = KEY_CODES[key]
  for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode })
}

/** 沒顯示的視窗不跑動畫，關閉中的對話框會一直留在 DOM。 */
async function showPanel() {
  await evaluateIn(inspectPort, () => true, `(() => { process.mainModule.require('electron').BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('index.html#panel')).showInactive(); return true })()`)
  await waitFor('panel visible', () => evaluateIn(debugPort, isPanel, `document.visibilityState === 'visible' && document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('agent').panelOpenCount > 0`))
}

async function checkThemeEditor() {
  const panel = await connectTarget(debugPort, isPanel)
  const click = selector => panel.evaluate(`(() => { const button = document.querySelector(${JSON.stringify(selector)}); button?.click(); return Boolean(button) })()`)
  const shows = selector => waitFor(selector, () => panel.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)).then(() => true, () => false)
  // Vue 的錯誤交給 errorHandler 回報主程序，不會出現在 console。
  await panel.evaluate(`(() => {
    const config = document.querySelector('#app').__vue_app__.config, report = config.errorHandler
    window.vueErrors = []
    config.errorHandler = (error, ...rest) => { window.vueErrors.push(String(error)); report(error, ...rest) }
  })()`)
  const openSettings = () => panel.evaluate(`document.querySelector('.panel-header .header-more').parentElement.querySelectorAll(':scope > button')[0].click()`)

  for (const [how, close] of [['Escape', () => pressKey(panel, 'Escape')], ['the close button', () => click('.scrim .head button')]]) {
    await openSettings()
    await shows('.settings-layout')
    await shows('[data-testid="my-theme-new"]')
    await click('[data-testid="my-theme-new"]')
    check(`the theme editor opens (${how})`, await shows('[data-testid="panel-theme-editor"]'))
    check(`everything outside the editor is inert (${how})`, await panel.evaluate(`Boolean(document.querySelector('.panel-header').closest('[inert]') && !document.querySelector('.scrim').closest('[inert]'))`))
    await close()
    await waitFor('editor closed', () => panel.evaluate(`!document.querySelector('.scrim')`))
    await waitFor('the first-run wizard is gone', () => panel.evaluate(`!document.querySelector('.setup-overlay')`))
    check(`nothing stays inert after closing with ${how}`, await panel.evaluate(`!document.querySelector('[inert]')`))
    await click('.panel-header button')
    check(`Back shows the sessions after closing with ${how}`, await shows('.dashboard-nav'))
    await openSettings()
    check(`Settings open again after closing with ${how}`, await shows('.settings-layout'))
    await click('.panel-header button')
    await shows('.dashboard-nav')
  }
  const errors = await panel.evaluate('window.vueErrors')
  check('the panel reports no Vue error', errors.length === 0, errors[0]?.slice(0, 200))
  panel.close()
}

/** 選單依實際空間選方向：觸發按鈕靠左、靠近底部時，每一項仍要完整看得到、點得到。 */
async function checkThemeMenu() {
  const panel = await connectTarget(debugPort, isPanel)
  const press = selector => waitFor(selector, () => panel.evaluate(`(() => { const button = document.querySelector(${JSON.stringify(selector)}); if (!button || button.disabled) return false; button.click(); return true })()`))
  await panel.evaluate(`document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('agent').openSettings()`)
  await press('#settings-tab-general')
  await press('[data-testid="my-theme-new"]')
  await waitFor('editor', () => panel.evaluate(`(() => { const input = document.querySelector('[data-editor-name] input'); if (!input) return false; input.value = 'menu'; input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`))
  await press('[data-testid="editor-save"]')
  const trigger = '[data-testid^="my-theme-menu-"]'
  await waitFor('saved theme', () => panel.evaluate(`Boolean(document.querySelector('${trigger}'))`))
  await panel.evaluate(`document.querySelector('.scrim .head button')?.click()`)
  await waitFor('nothing on top', () => panel.evaluate(`!document.querySelector('.scrim, .setup-overlay')`))
  for (const block of ['start', 'end']) {
    const seen = await panel.evaluate(`(async () => {
      const node = document.querySelector('${trigger}'), button = node.closest('button') ?? node.querySelector('button')
      button.scrollIntoView({ block: '${block}' })
      button.click()
      await new Promise(done => setTimeout(done, 100))
      const items = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map(item => {
        const box = item.getBoundingClientRect()
        return [box.left + 2, box.right - 2].every(x => item.contains(document.elementFromPoint(x, box.top + box.height / 2)))
      })
      button.click()
      return items
    })()`)
    check(`every item of a theme's menu is visible with its button at the ${block}`, seen.length === 4 && seen.every(Boolean), JSON.stringify(seen))
  }
  const store = `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('agent')`
  const button = `(document.querySelector('${trigger}').closest('button') ?? document.querySelector('${trigger} button'))`
  await panel.evaluate(`${button}.click()`)
  await waitFor('menu', () => panel.evaluate(`document.activeElement?.matches('[role="menuitem"]')`))
  await panel.evaluate(`${store}.openSetupWizard()`)
  await waitFor('wizard', () => panel.evaluate(`Boolean(document.querySelector('.setup-overlay')?.contains(document.activeElement))`))
  check('a dialog that opens over an open menu closes the menu', await panel.evaluate(`!document.querySelector('[role="menu"]')`))
  await pressKey(panel, 'Escape')
  await waitFor('nothing on top', () => panel.evaluate(`!document.querySelector('.setup-overlay')`))
  await panel.evaluate(`document.querySelector('[role="menu"]') || ${button}.click()`)
  await waitFor('delete', () => panel.evaluate(`(() => { const items = document.querySelectorAll('[role="menuitem"]'); items[3]?.click(); return items.length === 4 })()`))
  await press('.scrim [data-confirm]')
  await waitFor('theme deleted', () => panel.evaluate(`!document.querySelector('${trigger}')`))
  check('the focus stays on the page after the button that opened the dialog is gone', await waitFor('focus', () => panel.evaluate(`Boolean(document.activeElement?.closest('[data-testid="my-panel-themes"]'))`)).then(() => true, () => false), await panel.evaluate(`document.activeElement?.outerHTML.slice(0, 160)`))
  await panel.evaluate(`document.querySelector('.panel-header button').click()`)
  await waitFor('sessions', () => panel.evaluate(`Boolean(document.querySelector('.dashboard-nav'))`))
  panel.close()
}

/** 疊在一起時只有最上層能用；底下換頁也不會多出可以聚焦的東西；關閉後焦點回到觸發的按鈕。 */
async function checkDialogStack() {
  const panel = await connectTarget(debugPort, isPanel)
  const store = `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('agent')`
  const press = selector => waitFor(selector, () => panel.evaluate(`(() => { const button = document.querySelector(${JSON.stringify(selector)}); if (!button || button.disabled) return false; button.focus(); button.click(); return true })()`))
  const gone = selector => waitFor(`${selector} gone`, () => panel.evaluate(`!document.querySelector('${selector}')`))
  const focused = selector => waitFor(`focus on ${selector}`, () => panel.evaluate(`Boolean(document.activeElement?.closest(${JSON.stringify(selector)}))`)).then(() => true, () => false)
  // 能聚焦的都在最上層裡，而且它的每顆按鈕都點得到。
  const onlyUsable = selector => waitFor(`only ${selector}`, () => panel.evaluate(`(() => {
    const top = document.querySelector(${JSON.stringify(selector)})
    if (!top || top.getAnimations({ subtree: true }).length) return false
    const outside = [...document.querySelectorAll('.app-container :is(button, input, select, a[href], [tabindex="0"])')].filter(node => !top.contains(node) && !node.closest('[inert]'))
    const buttons = [...top.querySelectorAll('button:not([disabled])')].filter(node => node.closest('footer, header, .wizard-header, .wizard-actions'))
    return outside.length === 0 && buttons.length > 0 && buttons.every(node => { const box = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) })
  })()`)).then(() => true, () => false)
  const settle = () => sleep(250)

  await panel.evaluate(`window.electronAPI.setPluginGlobalPreferences({ developerMode: true })`)
  await panel.evaluate(`${store}.openSettings()`)

  await press('#settings-tab-general')
  await press('[data-testid="my-theme-new"]')
  await waitFor('editor', () => panel.evaluate(`Boolean(document.querySelector('[data-testid="panel-theme-editor"]'))`))
  const hintShown = `[...document.querySelectorAll('.scrim [role="tooltip"]')].some(node => node.checkVisibility())`
  await waitFor('hint', () => panel.evaluate(`(() => { const hint = document.querySelector('.scrim .tooltip-anchor :is(button, [tabindex])'); hint?.focus(); return ${hintShown} })()`))
  await pressKey(panel, 'Escape')
  await settle()
  check('Escape closes a hint without closing the dialog around it', await panel.evaluate(`!${hintShown} && Boolean(document.querySelector('[data-testid="panel-theme-editor"]'))`))
  await panel.evaluate(`document.querySelector('[data-editor-name] input').focus()`)
  await panel.send('Input.imeSetComposition', { text: 'ㄓㄨ', selectionStart: 2, selectionEnd: 2 })
  await pressKey(panel, 'Escape')
  await settle()
  check('Escape while composing text does not close the dialog', await panel.evaluate(`Boolean(document.querySelector('[data-testid="panel-theme-editor"]'))`))
  await panel.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
  await panel.evaluate(`${store}.backToSessions()`)
  await waitFor('sessions', () => panel.evaluate(`Boolean(document.querySelector('.dashboard-nav'))`))
  check('a page shown behind an open dialog is inert', await onlyUsable('.scrim'))
  await panel.evaluate(`${store}.openSetupWizard()`)
  check('a dialog opened later is the only usable one', await onlyUsable('.setup-overlay') && await focused('.setup-wizard'))
  await pressKey(panel, 'Escape')
  await gone('.setup-overlay')
  await settle()
  check('one Escape closes one dialog and returns to the one below', await onlyUsable('.scrim') && await focused('.scrim'))
  // 焦點回到提示按鈕，提示會再出現並先用掉一次 Esc，所以先移開。
  await panel.evaluate(`document.querySelector('.scrim .head button').focus()`)
  await pressKey(panel, 'Escape')
  await gone('.scrim')

  await panel.evaluate(`${store}.openSettings()`)
  for (const [overlay, close, resizes] of [['.setup-overlay', '.setup-overlay .wizard-header button', false], ['.mcp-overlay', '.mcp-overlay .wizard-actions button', false], ['.setup-overlay', '.setup-overlay .wizard-header button', true]]) {
    await press('#settings-tab-integrations')
    const opener = await waitFor('opener', () => panel.evaluate(`(() => {
      const openers = [...document.querySelectorAll('#settings-panel button.block')]
      const button = openers[${overlay === '.mcp-overlay' ? 1 : 3}]
      if (!button) return false
      button.dataset.opener = ${JSON.stringify(overlay)}
      button.focus(); button.click()
      return true
    })()`))
    check(`${overlay} is the only usable layer`, opener && await onlyUsable(overlay))
    if (overlay === '.mcp-overlay') {
      await panel.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 420, deviceScaleFactor: 0, mobile: false })
      check('the MCP panel keeps its buttons in a small window', await onlyUsable(overlay))
      await panel.send('Emulation.clearDeviceMetricsOverride')
    }
    // 視窗在精靈關閉時會縮回原寬度，固定大小才點得到同一處；resizes 則讓它縮小，第二下按在同一個螢幕位置。
    if (!resizes) await panel.send('Emulation.setDeviceMetricsOverride', { width: 460, height: 720, deviceScaleFactor: 0, mobile: false })
    await onlyUsable(overlay)
    // 連點兩下：第一下關掉對話框，第二下不能按到底下的東西；「減少動態效果」時對話框立刻消失，也一樣。
    await panel.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: overlay === '.mcp-overlay' ? 'reduce' : 'no-preference' }] })
    const { x, y, width, left, top } = await panel.evaluate(`(() => {
      window.clicked = []
      document.querySelector('#app').addEventListener('click', window.noteClick ??= event => window.clicked.push(event.target.closest('.setup-overlay, .mcp-overlay')?.className ?? event.target.outerHTML.slice(0, 120)), true)
      const box = document.querySelector(${JSON.stringify(close)}).getBoundingClientRect()
      return { x: box.x + box.width / 2, y: box.y + box.height / 2, width: innerWidth, left: screenX, top: screenY }
    })()`)
    const pressedAt = Date.now() / 1000
    const clickAt = async (at, clickCount, timestamp) => {
      for (const type of ['mousePressed', 'mouseReleased']) await panel.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount, timestamp })
    }
    await clickAt({ x, y }, 1, pressedAt)
    if (resizes) await waitFor('smaller window', () => panel.evaluate(`innerWidth < ${width}`))
    const moved = resizes ? await panel.evaluate(`({ x: ${left} - screenX, y: ${top} - screenY })`) : { x: 0, y: 0 }
    // 視窗大小變了，瀏覽器會把第二下重新算成第 1 下。
    await clickAt({ x: x + moved.x, y: y + moved.y }, resizes ? 1 : 2, pressedAt + 0.15)
    const clicked = await panel.evaluate('window.clicked')
    check(`a double click that closes ${overlay}${resizes ? ' and shrinks the window' : ''} presses nothing below`, clicked.length === 1 && clicked[0].startsWith(overlay.slice(1)), JSON.stringify(clicked))
    await gone(overlay)
    await panel.send('Emulation.clearDeviceMetricsOverride')
    await panel.send('Emulation.setEmulatedMedia', { features: [] })
    check(`the focus returns to the button that opened ${overlay}`, await focused(`[data-opener="${overlay}"]`))
  }

  // 安裝計畫晚於另一個對話框抵達。
  await press('#settings-tab-plugins')
  await evaluateIn(inspectPort, () => true, `globalThis.__agentPetsE2E.dialogQueue.push(${JSON.stringify(resolve(import.meta.dirname, '../tests/fixtures/plugins/ok-panel'))}); true`)
  await press('.plugin-header-actions [aria-haspopup]')
  await waitFor('install menu', () => panel.evaluate(`(() => { const items = document.querySelectorAll('[role="menuitem"]'); if (items.length !== 2) return false; items[1].click(); ${store}.openSetupWizard(); return true })()`))
  check('an install sheet that arrives over another dialog is usable', await onlyUsable('.sheet-scrim') && await focused('.sheet'))
  await pressKey(panel, 'Escape')
  await gone('.sheet-scrim')
  check('closing the sheet returns to the dialog below', await onlyUsable('.setup-overlay') && await focused('.setup-wizard'))
  await pressKey(panel, 'Escape')
  await gone('.setup-overlay')
  await settle()
  check('nothing stays inert and the focus is not lost', await panel.evaluate(`!document.querySelector('[inert]') && document.activeElement !== document.body`))
  const errors = await panel.evaluate('window.vueErrors')
  check('stacked dialogs report no Vue error', errors.length === 0, errors[0]?.slice(0, 200))
  await panel.evaluate(`${store}.backToSessions()`)
  panel.close()
}

/** 組字中的 Enter 和 Esc 屬於輸入法；刪掉寵物之後，觸發的按鈕已經不在，焦點仍留在清單裡。 */
async function checkImportedPet() {
  const panel = await connectTarget(debugPort, isPanel)
  const zip = join(app.root, 'pet.zip')
  writeFileSync(zip, zipSync({
    'pet.json': Buffer.from(JSON.stringify({ id: 'layout-pet', displayName: 'Layout pet' })),
    'spritesheet.webp': readFileSync(resolve(import.meta.dirname, '../public/pets/ikun/spritesheet.webp')),
  }, { level: 0 }))
  await evaluateIn(inspectPort, () => true, `globalThis.__agentPetsE2E.dialogQueue.push(${JSON.stringify(zip)}); true`)
  await panel.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  const press = selector => waitFor(selector, () => panel.evaluate(`(() => { const button = [...document.querySelectorAll(${JSON.stringify(selector)})].at(-1); if (!button || button.disabled) return false; button.focus(); button.click(); return true })()`))
  await panel.evaluate(`document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('agent').openSettings()`)
  await press('#settings-tab-pets')
  await press('.import-row button')
  await waitFor('preview', () => panel.evaluate(`Boolean(document.querySelector('.import-preview'))`))
  await press('.scrim footer button')
  const row = '.pet-row:has(#pet-radio-layout-pet)'
  await press(`${row} .pet-actions button:first-child`)
  const renaming = () => panel.evaluate(`Boolean(document.querySelector('.pet-rename-field input'))`)
  await waitFor('rename field', renaming)
  await panel.evaluate(`document.querySelector('.pet-rename-field input').focus()`)
  for (const key of ['Enter', 'Escape']) {
    await panel.send('Input.imeSetComposition', { text: 'ㄓㄨ', selectionStart: 2, selectionEnd: 2 })
    await pressKey(panel, key)
    await sleep(100)
    check(`${key} while composing text keeps the rename field open`, await renaming())
    if (!await renaming()) await press(`${row} .pet-actions button:first-child`)
    await panel.evaluate(`document.querySelector('.pet-rename-field input').focus()`)
  }
  await panel.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
  await pressKey(panel, 'Escape')
  await waitFor('rename field closed', async () => !await renaming())
  await press(`${row} .pet-actions button:last-child`)
  await press('.scrim [data-confirm]')
  await waitFor('pet removed', () => panel.evaluate(`!document.querySelector('#pet-radio-layout-pet')`))
  check('the focus stays in the list after a pet is removed', await waitFor('focus', () => panel.evaluate(`Boolean(document.activeElement?.closest('.pet-list'))`)).then(() => true, () => false))
  await panel.evaluate(`document.querySelector('.panel-header button').click()`)
  panel.close()
}

/** 截斷的文字要有完整內容可看，頁面不能橫向捲動，每顆按鈕捲到眼前後都點得到。可展開的列和附捲動按鈕的分頁列有自己的方式看全文。 */
const LAYOUT_PROBLEMS = `(() => {
  const problems = [], describe = node => (node.className || node.tagName) + ': ' + (node.getAttribute('aria-label') || node.textContent).trim().slice(0, 40)
  const nodes = [...document.querySelectorAll('.status-panel, .status-panel *')].filter(node => node.checkVisibility() && !node.closest('[inert], svg, [aria-hidden="true"], .sr-only'))
  for (const node of nodes) {
    const { overflowX, overflowY } = getComputedStyle(node), text = node.textContent.trim()
    if (node.matches('.status-panel') && node.scrollHeight > node.clientHeight + 1) problems.push('cut off below ' + describe(node))
    if (overflowX === 'visible' || node.scrollWidth <= node.clientWidth + 1 || !text || node.matches('input, select, .segmented-scroll > *')) continue
    if (overflowX !== 'hidden') problems.push('scrolls sideways ' + describe(node))
    else if (!node.closest('[aria-expanded]') && !node.closest('[title]')?.title) problems.push('truncated ' + describe(node))
  }
  for (const button of nodes.filter(node => node.matches('button, select') && !node.disabled)) {
    button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const box = button.getBoundingClientRect(), x = box.x + box.width / 2, y = box.y + box.height / 2
    if (!button.contains(document.elementFromPoint(x, y))) problems.push('cannot be clicked ' + describe(button))
  }
  return [...new Set(problems)]
})()`

/** 沒有名稱的控制項，或名稱已經包含說明、會被念兩次的控制項。 */
async function unclearControls(page) {
  const { nodes } = await page.send('Accessibility.getFullAXTree')
  const roles = new Set(['button', 'checkbox', 'combobox', 'dialog', 'alertdialog', 'menuitem', 'radio', 'spinbutton', 'switch', 'tab', 'textbox', 'searchbox'])
  return nodes.filter(node => !node.ignored && roles.has(node.role?.value)).map(node => [node.role.value, node.name?.value.trim() ?? '', node.description?.value ?? ''])
    .filter(([role, name, help]) => !name || (['switch', 'checkbox'].includes(role) && help && name.includes(help))).map(item => item.join(' '))
}

async function checkSmallestPanel() {
  const panel = await connectTarget(debugPort, isPanel)
  const store = `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('agent')`
  // 分頁第一次打開才掛載，那時就已經是使用中；離開期間的新紀錄，回來時也要看得到。
  const openHistory = () => panel.evaluate(`document.querySelector('#tab-history').click()`)
  const historyShows = selector => waitFor(selector, () => panel.evaluate(`Boolean(document.querySelector('#panel-history .history-overview ${selector}'))`)).then(() => true, () => false)
  await openHistory()
  check('the history loads the first time its tab is opened', await historyShows('*'))
  await panel.evaluate(`document.querySelector('#tab-sessions').click()`)
  const eventToken = readFileSync(join(app.root, 'home', DEPLOY_DIR_NAME, DEPLOY_FILES.eventToken), 'utf8').trim()
  for (const [session, state] of [[0, 'thinking'], [0, 'success'], [1, 'thinking'], [2, 'offline'], [3, 'offline']]) {
    const response = await fetch(`http://${LOCAL_WIRE_HOST}:${HOOK_PORT_BASE}${LOCAL_WIRE_PATHS.events}`, {
      method: 'POST', headers: { 'content-type': 'application/json', [LOCAL_WIRE_HEADERS.eventToken]: eventToken },
      body: JSON.stringify({ source: 'claude', sessionId: `layout-${session}`, project: `/tmp/a-project-with-a-really-long-directory-name-${session}`, state, originalEvent: state === 'success' ? 'Stop' : 'UserPromptSubmit', timestamp: Date.now() }),
    })
    if (!response.ok) throw new Error(`event refused: ${response.status} ${await response.text()}`)
  }
  await panel.evaluate(`window.electronAPI.setDesktopPreferences({ locale: 'en-US', claudePermissionRespondEnabled: true })`)
  await waitFor('English', () => panel.evaluate(`document.documentElement.lang === 'en'`))
  await panel.evaluate(`window.electronAPI.setPluginGlobalPreferences({ pluginsEnabled: true })`)
  await panel.evaluate(`${store}.setProjectPetsEnabled(true)`)
  await panel.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 420, deviceScaleFactor: 0, mobile: false })
  const page = async (name, ready) => {
    await waitFor(name, () => panel.evaluate(`Boolean(document.querySelector(${JSON.stringify(ready)}))`))
    await sleep(250)
    const problems = [...await panel.evaluate(LAYOUT_PROBLEMS), ...await unclearControls(panel)]
    // 字寬隨平台與字型不同：字距加大後也不能多出看不見的橫向捲動。
    await panel.evaluate(`(() => { const wider = new CSSStyleSheet(); wider.replaceSync('* { letter-spacing: 0.08em !important }'); document.adoptedStyleSheets = [wider] })()`)
    problems.push(...(await panel.evaluate(LAYOUT_PROBLEMS)).filter(problem => problem.startsWith('scrolls')).map(problem => `with wider text ${problem}`))
    await panel.evaluate(`document.adoptedStyleSheets = []`)
    check(`the smallest panel shows all of ${name}`, problems.length === 0, problems.slice(0, 6).join(' | '))
  }
  await page('the sessions', '.offline-session-item')
  await panel.evaluate(`document.querySelector('.offline-session-item button').focus(); document.activeElement.click()`)
  check('removing a session moves the focus to the next one', await waitFor('focus', () => panel.evaluate(`document.querySelectorAll('.offline-session-item').length === 1 && Boolean(document.activeElement?.closest('.offline-session-item'))`)).then(() => true, () => false))
  const done = await ask({ source: 'claude', permission: 'mcp__github__create_pull_request_review_comment', detail: `${COMMAND} && `.repeat(9) })
  await page('a permission request', '.inline-permission-card')
  await done()
  await waitFor('no request', () => panel.evaluate(`!document.querySelector('.inline-permission-card')`))
  await openHistory()
  check('the history shows what was recorded while its tab was closed', await historyShows('details'))
  await page('the history', '#panel-history details')
  await panel.evaluate(`${store}.openSettings()`)
  for (const [group, ready] of [['general', '[data-testid="my-theme-new"]'], ['pets', '.project-pet-row'], ['desktop', '.permission-audit-list'], ['integrations', '.app-controls'], ['plugins', '#plugin-tab-installed']]) {
    await waitFor(group, () => panel.evaluate(`(() => { const tab = document.querySelector('#settings-tab-${group}'); tab?.click(); return Boolean(tab) })()`))
    await page(`the ${group} settings`, ready)
  }
  await panel.send('Emulation.clearDeviceMetricsOverride')
  await panel.evaluate(`${store}.backToSessions()`)
  panel.close()
}

let requests = 0
const tokenPath = join(app.root, 'home', DEPLOY_DIR_NAME, DEPLOY_FILES.permissionToken)

async function post(path, body) {
  const response = await fetch(`http://${LOCAL_WIRE_HOST}:${HOOK_PORT_BASE + 1}${path}`, {
    method: 'POST', signal: AbortSignal.timeout(5_000),
    headers: { 'content-type': 'application/json', [LOCAL_WIRE_HEADERS.permissionToken]: readFileSync(tokenPath, 'utf8').trim() },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`${path} refused: ${response.status} ${await response.text()}`)
}

async function ask(fields) {
  requests += 1
  const lookup = { source: fields.source ?? 'opencode-cli', instanceId: 'e2e', permissionId: `permission-${requests}`, nonce: String(requests).padStart(32, '0') }
  await post(LOCAL_WIRE_PATHS.permissionRequest, { ...lookup, sessionId: `session-${requests}`, scope: `scope-${requests}`, project: '/tmp/a-project-with-a-long-name', permission: 'bash', ...fields })
  return () => post(LOCAL_WIRE_PATHS.permissionResolved, lookup)
}

const COMMAND = 'pnpm exec vite build && rm -rf node_modules/.cache/some-long-directory'
const CASES = {
  'a short command': { source: 'claude', permission: 'Bash', detail: 'git status' },
  'an ordinary command': { source: 'claude', permission: 'Bash', detail: COMMAND },
  'a command that needs scrolling': { source: 'claude', permission: 'Bash', detail: `${COMMAND} && `.repeat(3).slice(0, 270) },
  'a command too long to allow': { source: 'claude', permission: 'Bash', detail: `${COMMAND} && `.repeat(9) },
  'a command of a tool with a long name': { source: 'claude', permission: 'mcp__github__create_pull_request_review_comment', detail: COMMAND },
  'a request with global shortcuts': { permission: 'read', title: COMMAND },
  'a command under a long title': { title: 'Remove the build output and every cached file before building the project again', patterns: [COMMAND] },
}

/** 短於這個長度的指令必須整段可見；更長的至少看得到第一行。 */
const FULLY_VISIBLE_CHARS = COMMAND.length

/** 指令與兩個按鈕都要在泡泡可見範圍內；捲動容器的裁切也算。 */
const MEASURE = `(() => {
  const bubble = document.querySelector('.permission-request')
  const text = bubble?.querySelector('.permission-details-code, .permission-details-summary')
  if (!text) return null
  const range = document.createRange()
  range.selectNodeContents(text)
  if (!text.matches('.permission-details-summary') || text.textContent.length > ${FULLY_VISIBLE_CHARS}) range.setEnd(text.firstChild, 1)
  const visible = rect => {
    let top = Math.max(rect.top, 0), bottom = Math.min(rect.bottom, innerHeight)
    for (let node = text.parentElement; node; node = node.parentElement) {
      if (node.contains(bubble) || getComputedStyle(node).overflowY === 'visible') continue
      const box = node.getBoundingClientRect(); top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom)
    }
    return (bottom - top) / rect.height
  }
  const box = bubble.getBoundingClientRect()
  const body = bubble.querySelector('.permission-request-body')
  return {
    command: visible(range.getBoundingClientRect()),
    buttons: [...bubble.querySelectorAll('.permission-request-actions button')].every(button => {
      const rect = button.getBoundingClientRect()
      return button.scrollWidth <= button.clientWidth && rect.top >= box.top && rect.bottom <= box.bottom && button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
    }),
    allow: !bubble.querySelector('.permission-button.allow').disabled,
    hint: getComputedStyle(bubble.querySelector('.permission-keyboard-hint')).display !== 'none',
    height: Math.round(box.height), body: body && [body.clientHeight, body.scrollHeight],
    reachable: !body || body.scrollHeight <= body.clientHeight || (body.scrollTop = 1e6, body.scrollTop + body.clientHeight >= body.scrollHeight - 1),
    ...(body && (body.scrollTop = 0, {})),
  }
})()`

async function checkPermissionBubble() {
  const pet = await connectTarget(debugPort, isPet)
  await waitFor('permission token', () => existsSync(tokenPath))
  await pet.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  for (const locale of ['zh-TW', 'en-US']) {
    await evaluateIn(debugPort, isPanel, `window.electronAPI.setDesktopPreferences({ locale: ${JSON.stringify(locale)}, claudePermissionRespondEnabled: true })`)
    await waitFor(`locale ${locale}`, () => pet.evaluate(`document.documentElement.lang === ${JSON.stringify(HTML_LANG[locale])}`))
    for (const [name, first] of Object.entries(CASES)) {
      for (const queued of [false, true]) {
        const settle = [await ask(first), ...(queued ? [await ask({ title: 'next' }), await ask({ title: 'last' })] : [])]
        await waitFor('bubble', () => pet.evaluate(`document.querySelector('.permission-request-queue')?.textContent.trim().endsWith('/${settle.length}')`))
        // 點擊保護結束時焦點會移到「拒絕」，等它發生過再量。
        await waitFor('focus on Deny', () => pet.evaluate(`document.activeElement?.matches('.permission-button.deny')`))
        for (const keyboard of [false, true]) {
          await pet.evaluate(keyboard ? `document.querySelector('.permission-button.deny').focus()` : 'document.activeElement?.blur()')
          const seen = await pet.evaluate(MEASURE)
          check(`${locale}: ${name}${queued ? ', queued' : ''}${keyboard ? ', keyboard hint' : ''}`,
            seen && seen.command >= 0.99 && seen.buttons && seen.reachable && seen.hint === keyboard, JSON.stringify(seen))
        }
        if (queued) await checkQueueList(pet, locale)
        else await checkPanelCard(`${locale}: ${name}`)
        for (const done of settle.reverse()) await done()
        await waitFor('bubble gone', () => pet.evaluate(`!document.querySelector('.permission-request .permission-request-queue')`))
      }
    }
  }
  await checkLeavingBubble(pet)
  await checkPanelDoubleClick()
  await checkAllowKeyBehindQueue(pet)
  pet.close()
  await checkCrashedPetPage()
}

async function checkCrashedPetPage() {
  await waitFor('no request left', async () => {
    for (let id = 1; id <= requests; id += 1) {
      await post(LOCAL_WIRE_PATHS.permissionResolved, { source: 'opencode-cli', instanceId: 'e2e', permissionId: `permission-${id}` }).catch(() => {})
    }
    return evaluateIn(debugPort, isPet, `!document.querySelector('.permission-request-queue')`)
  })
  await ask({ permission: 'read', title: 'crash' })
  const main = body => evaluateIn(inspectPort, () => true, `(() => { const { BrowserWindow, globalShortcut } = process.mainModule.require('electron'); ${body} })()`)
  const registered = () => main(`return globalShortcut.isRegistered('CommandOrControl+Shift+Y')`)
  if (!await waitFor('shortcut', registered).catch(() => false)) return console.log('SKIP shortcuts are taken on this machine, so a crash cannot be checked')
  // 頁面重新載入後會自己清掉回報，所以要在當掉的當下檢查。
  const kept = await main(`
    const { webContents } = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === 'agent-pets://app/index.html')
    return new Promise(resolve => {
      webContents.once('render-process-gone', () => setTimeout(() => resolve(globalShortcut.isRegistered('CommandOrControl+Shift+Y')), 20))
      // forcefullyCrashRenderer 會先寫核心傾印，在 CI 上可能超過 5 秒。
      process.kill(webContents.getOSProcessId(), 'SIGKILL')
    })`)
  check('a crashed pet page keeps no global shortcut', kept === false)
}

/** 第一筆在別處解決、泡泡正在離場時，點擊或按 Y 都不能答到還沒看到的下一筆。 */
async function checkLeavingBubble(pet) {
  for (const input of ['click', 'Y']) {
    const settle = [await ask({ permission: 'read', title: 'first' }), await ask({ permission: 'read', title: 'second' })]
    await waitFor('allow is ready', () => pet.evaluate(`!(document.querySelector('.permission-button.allow')?.disabled ?? true)`))
    check(`Deny takes the focus once it can be pressed (${input})`, await waitFor('focus', () => pet.evaluate(`document.activeElement?.matches('.permission-button.deny')`)).then(() => true, () => false))
    const { x, y } = await pet.evaluate(`(() => { const box = document.querySelector('.permission-button.allow').getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 } })()`)
    if (input === 'click') await pet.evaluate('document.activeElement?.blur()')
    const leaving = pet.evaluate(`new Promise(resolve => {
      const look = () => document.querySelector('.toast-leave-active') ? resolve(true) : requestAnimationFrame(look)
      look()
    })`)
    await settle[0]()
    await leaving
    if (input === 'Y') await pressKey(pet, 'y')
    else for (const type of ['mousePressed', 'mouseReleased']) await pet.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    const next = await pet.evaluate(`(() => { const next = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('agent').permissionRequest; return [next?.description, next?.status] })()`)
    check(`${input} on a leaving bubble does not answer the next request`, next[0] === 'second' && next[1] === 'pending', JSON.stringify(next))
    await settle[1]()
    await waitFor('bubble gone', () => pet.evaluate(`!document.querySelector('.permission-request .permission-request-queue')`))
  }
}

/** 在面板連點兩下「允許」，第二下落在剛換上來的下一筆，不能算數。 */
async function checkPanelDoubleClick() {
  const settle = [await ask({ permission: 'read', title: 'first' }), await ask({ permission: 'read', title: 'second' })]
  const clicking = evaluateIn(debugPort, isPanel, `new Promise(resolve => {
    const store = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('agent')
    const allow = () => [...document.querySelectorAll('.panel-inline-permission button')].at(-1)
    let clicked = false
    const look = () => {
      if (!clicked && store.permissionRequest?.description === 'first' && allow()?.disabled === false) { clicked = true; allow().click() }
      if (store.permissionRequest?.description !== 'second') return setTimeout(look, 10)
      allow().click()
      setTimeout(() => { allow().click(); resolve([store.permissionRequest?.description, store.permissionRequest?.status]) }, 100)
    }
    look()
  })`)
  await waitFor('first answered', () => evaluateIn(debugPort, isPanel, `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('agent').permissionRequest?.status === 'deciding'`))
  await settle[0]()
  const next = await clicking
  await sleep(300)
  const after = await evaluateIn(debugPort, isPanel, `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('agent').permissionRequest?.status`)
  check('a double click on Allow in the panel answers one request', next[0] === 'second' && next[1] === 'pending' && after === 'pending', JSON.stringify([next, after]))
  await settle[1]()
}

async function checkAllowKeyBehindQueue(pet) {
  for (const title of ['first', 'second']) await ask({ permission: 'read', title })
  const position = total => pet.evaluate(`document.querySelector('.permission-request-queue')?.textContent.trim().endsWith('/${total}')`)
  await waitFor('two requests', () => position(2))
  await sleep(CLICK_GUARD_MS)
  // 被其他程式佔用時是 unavailable，一樣表示主程序有替這筆註冊過。
  const hotkey = () => pet.evaluate(`Boolean(document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('agent').permissionRequest?.hotkey)`)
  check('the shown request gets the global shortcuts', await waitFor('shortcuts', hotkey).then(() => true, () => false))
  await pet.evaluate(`(() => { const toggle = document.querySelector('.permission-queue-toggle'); toggle.focus(); toggle.click() })()`)
  check('the global shortcuts go away while the queue hides the request', await waitFor('no shortcuts', async () => !await hotkey()).then(() => true, () => false))
  await pressKey(pet, 'y')
  await sleep(CLICK_GUARD_MS)
  const deciding = () => pet.evaluate(`document.querySelector('.permission-request').classList.contains('deciding')`)
  check('Y allows nothing while the queue hides the request', await position(2) && !await deciding())
  await pet.evaluate(`document.querySelector('.permission-queue-toggle').click()`)
  await pressKey(pet, 'y')
  check('Y allows the request once it is shown again', await waitFor('decision', deciding).then(() => true, () => false))
}

async function checkPanelCard(name) {
  const seen = await waitFor('panel card', () => evaluateIn(debugPort, isPanel, `(() => {
    const region = document.querySelector('.inline-permission-details')
    if (!region) return null
    const box = region.getBoundingClientRect(), text = region.firstElementChild.getBoundingClientRect()
    const clipped = [...region.querySelectorAll('p, pre')].some(node => node.scrollHeight > node.clientHeight + 1 && getComputedStyle(node).overflowY !== 'auto')
    return { start: text.top >= box.top, clipped, reachable: region.scrollHeight <= region.clientHeight || getComputedStyle(region).overflowY === 'auto' }
  })()`)).catch(() => null)
  check(`${name}, panel card`, seen?.start && !seen.clipped && seen.reachable, JSON.stringify(seen))
}

async function checkQueueList(pet, locale) {
  const toggle = () => pet.evaluate(`document.querySelector('.permission-queue-toggle').click()`)
  await toggle()
  const open = await pet.evaluate(`(() => {
    const box = document.querySelector('.permission-request').getBoundingClientRect(), deny = document.querySelector('.permission-queue-deny').getBoundingClientRect()
    return { fits: deny.bottom <= box.bottom && deny.top >= box.top, allow: Boolean(document.querySelector('.permission-button.allow')) }
  })()`)
  check(`${locale}: the open queue fits and offers no Allow without the command`, open.fits && !open.allow, JSON.stringify(open))
  await toggle()
}

let failed = false
try {
  await run.ready({ timeoutMs: 60_000 })
  await waitFor('pet window', () => evaluateIn(debugPort, isPet, 'typeof window.electronAPI?.openPanel === "function"'))
  // 首次啟動會自己開面板、回到第一頁並移動焦點；等它發生過再開始，才不會落在測試中途。
  await waitFor('the first-run panel', () => evaluateIn(inspectPort, () => true, `process.mainModule.require('electron').BrowserWindow.getAllWindows().some(window => window.webContents.getURL().endsWith('index.html#panel') && window.isVisible())`))
  await evaluateIn(debugPort, isPet, 'window.electronAPI.openPanel(); true')
  await waitFor('panel', () => evaluateIn(debugPort, isPanel, `Boolean(document.querySelector('.dashboard-nav'))`))
  await showPanel()
  await checkThemeEditor()
  await checkThemeMenu()
  await checkDialogStack()
  await checkImportedPet()
  await checkSmallestPanel()
  await checkPermissionBubble()
} catch (error) {
  failed = true
  console.error(error)
}
console.log(`${checks.filter(Boolean).length}/${checks.length} checks passed`)
if (failed || checks.includes(false)) console.error(run.logTail?.() ?? '')
app.close()
release()
process.exit(failed || checks.includes(false) ? 1 : 0)
