import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron'
import { createDesktopWindows, type DesktopWindowsDeps } from '../electron/main/desktop-windows.ts'
import { createRendererPage, secureRendererWindow } from '../electron/main/renderer-page.ts'
import { fakeBrowserWindow } from './support/fake-electron.mts'

class FakeContents extends EventEmitter {
  openHandler: (() => unknown) | null = null
  setWindowOpenHandler(handler: () => unknown) { this.openHandler = handler }
  isDestroyed() { return false }
  reload() {}
}

class FakeWindow extends EventEmitter {
  readonly webContents = new FakeContents()
  readonly urls: string[] = []
  readonly options: BrowserWindowConstructorOptions
  destroyed = false
  constructor(options: BrowserWindowConstructorOptions) {
    super()
    this.options = options
  }
  setIgnoreMouseEvents() {}
  isDestroyed() { return this.destroyed }
  getContentBounds() { return { x: 0, y: 0, width: 480, height: 600 } }
  async loadURL(url: string) { this.urls.push(url) }
  close() {
    let prevented = false
    this.emit('close', { preventDefault: () => { prevented = true } })
    if (!prevented) this.destroy()
  }
  destroy() {
    this.destroyed = true
    this.emit('closed')
  }
}

function setup() {
  const created: FakeWindow[] = []
  const log: string[] = []
  const flags = { ready: true, quitting: false }
  const record = (name: string) => () => { log.push(name) }
  const events: DesktopWindowsDeps['events'] = {
    petCreated: record('petCreated'), petReady: record('petReady'), petLoaded: record('petLoaded'), petPageLost: record('petPageLost'),
    petVisibilityChanged: record('petVisibility'), petCloseRequested: record('petCloseRequested'), petClosed: record('petClosed'),
    panelCreated: record('panelCreated'), panelShown: record('panelShown'), panelHidden: record('panelHidden'),
    panelReloading: record('panelReloading'), panelWillResize: record('panelWillResize'), panelResized: record('panelResized'),
    panelBlurred: record('panelBlurred'), panelClosed: record('panelClosed'), shown: record('shown'), changed: record('changed'),
    rendererRecovered: record('recovered'), rendererGaveUp: record('gaveUp'),
  }
  const windows = createDesktopWindows({
    page: createRendererPage(undefined, true),
    preloadPath: '/app/preload.js',
    devTools: false,
    isAppReady: () => flags.ready,
    isQuitting: () => flags.quitting,
    createWindow: options => {
      const window = new FakeWindow(options)
      created.push(window)
      return window as unknown as BrowserWindow
    },
    petBounds: () => ({ x: 1, y: 2, width: 250, height: 232 }),
    panelSize: () => ({ width: 480, height: 600 }),
    events,
  })
  return { windows, created, log, flags }
}

test('a crashed or reloading pet page is reported, so nothing it showed counts as shown', () => {
  const { windows, created, log } = setup()
  windows.ensure()
  const [pet, panel] = created
  for (const event of ['render-process-gone', 'did-start-loading']) {
    log.length = 0
    panel.webContents.emit(event, {}, { reason: 'crashed' })
    assert.ok(!log.includes('petPageLost'))
    pet.webContents.emit(event, {}, { reason: 'crashed' })
    assert.ok(log.includes('petPageLost'), event)
  }
})

test('pet and panel windows keep their isolated webPreferences', () => {
  const { windows, created } = setup()
  assert.equal(windows.ensure(), true)
  assert.equal(created.length, 2)
  for (const window of created) {
    assert.deepEqual(window.options.webPreferences, {
      preload: '/app/preload.js',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      devTools: false,
    })
    assert.deepEqual(window.webContents.openHandler?.(), { action: 'deny' })
  }
  assert.deepEqual(created.map(window => window.urls), [['agent-pets://app/index.html'], ['agent-pets://app/index.html#panel']])
})

test('windows are created once and not before the app is ready', () => {
  const { windows, created, flags } = setup()
  flags.ready = false
  assert.equal(windows.ensure(), false)
  assert.equal(created.length, 0)
  flags.ready = true
  windows.ensure()
  windows.ensure()
  windows.createPanel()
  assert.equal(created.length, 2)
})

test('closing the pet hides it, and only quitting really closes both windows', () => {
  const { windows, created, log, flags } = setup()
  windows.ensure()
  created[0].close()
  assert.ok(log.includes('petCloseRequested'))
  assert.equal(windows.pet() !== null, true)
  flags.quitting = true
  created[0].close()
  assert.equal(windows.pet(), null)
  assert.equal(windows.panel(), null)
  assert.ok(log.includes('petClosed') && log.includes('panelClosed'))
})

test('a panel that keeps crashing is replaced; its late close does not clear the new one', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(console, 'warn', () => undefined)
  t.mock.method(console, 'error', () => undefined)
  const { windows, created, log } = setup()
  windows.ensure()
  windows.replaceBrokenPanel()
  assert.equal(created.length, 2)
  const broken = created[1]
  for (let i = 0; i < 4; i += 1) {
    broken.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
    t.mock.timers.tick(5_000)
  }
  assert.ok(log.includes('gaveUp'))
  const changes = log.filter(entry => entry === 'panelClosed').length
  windows.replaceBrokenPanel()
  assert.equal(created.length, 3)
  assert.equal(broken.destroyed, true)
  assert.equal(windows.panel(), created[2] as unknown as BrowserWindow)
  assert.equal(log.filter(entry => entry === 'panelClosed').length, changes)
})

test('renderer windows deny popups, foreign navigation and webviews', () => {
  const contents = new FakeContents()
  secureRendererWindow(fakeBrowserWindow({ webContents: contents as unknown as BrowserWindow['webContents'] }), createRendererPage(undefined, true).isTrustedUrl)
  assert.deepEqual(contents.openHandler?.(), { action: 'deny' })
  const prevented = (name: string, url?: string) => {
    let blocked = false
    contents.emit(name, { preventDefault: () => { blocked = true } }, url)
    return blocked
  }
  for (const name of ['will-navigate', 'will-redirect']) {
    assert.equal(prevented(name, 'https://evil.example/'), true, name)
    assert.equal(prevented(name, 'agent-pets://app/index.html#panel'), false, name)
  }
  assert.equal(prevented('will-attach-webview'), true)
})

test('only the renderer page itself is a trusted sender', () => {
  const packaged = createRendererPage('http://localhost:5173', true)
  assert.equal(packaged.url('panel'), 'agent-pets://app/index.html#panel')
  assert.equal(packaged.origin(), 'agent-pets://app')
  assert.equal(packaged.isTrustedUrl('agent-pets://app/index.html?x=1#panel'), true)
  for (const url of ['agent-pets://plugin/index.html', 'agent-pets://app/other.html', 'http://localhost:5173/', 'file:///index.html', 'not a url', '']) {
    assert.equal(packaged.isTrustedUrl(url), false, url)
  }
  const dev = createRendererPage('http://localhost:5173', false)
  assert.equal(dev.url('pet'), 'http://localhost:5173')
  assert.equal(dev.isTrustedUrl('http://localhost:5173/any'), true)
  assert.equal(dev.isTrustedUrl('http://localhost:5174/'), false)
  assert.equal(dev.isTrustedUrl('agent-pets://app/index.html'), false)
  assert.equal(createRendererPage('::bad::', false).origin(), null)
})
