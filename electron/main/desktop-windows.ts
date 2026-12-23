import type { BrowserWindow, BrowserWindowConstructorOptions, Rectangle } from 'electron'
import type { PanelSize } from '#shared/utils/panel-layout.ts'
import { attachRendererRecovery, type RendererRecovery } from './renderer-recovery.ts'
import { secureRendererWindow, type RendererPage } from './renderer-page.ts'
import { liveWindow, type WindowPair } from './window-pair.ts'

type WindowName = 'pet' | 'panel'

export interface DesktopWindowsDeps {
  page: RendererPage
  preloadPath: string
  devTools: boolean
  isAppReady(): boolean
  isQuitting(): boolean
  createWindow(options: BrowserWindowConstructorOptions): BrowserWindow
  petBounds(): Rectangle
  panelSize(): PanelSize
  events: {
    petCreated(): void
    petReady(): void
    petLoaded(): void
    /** 頁面當掉或重新載入：它先前回報的畫面狀態不再成立。 */
    petPageLost(): void
    petVisibilityChanged(): void
    /** 關閉寵物視窗等於隱藏；真正關閉只發生在結束程式時。 */
    petCloseRequested(): void
    petClosed(): void
    panelCreated(): void
    panelShown(size: PanelSize): void
    panelHidden(): void
    panelReloading(): void
    panelWillResize(): void
    panelResized(size: PanelSize): void
    panelBlurred(): void
    panelClosed(): void
    /** 任一視窗重新顯示：隱藏期間略過的廣播要補送。 */
    shown(window: BrowserWindow): void
    /** 視窗的建立或消失。 */
    changed(): void
    rendererRecovered(): void
    rendererGaveUp(): void
  }
}

/** 寵物與面板視窗的唯一擁有者：建立、載入、復原與銷毀都在這裡。 */
export interface DesktopWindows extends WindowPair {
  createPet(): void
  createPanel(): void
  /** 兩個視窗都在才回傳 true；缺的會補建。 */
  ensure(): boolean
  /** 渲染端反覆當機、自動復原已放棄的面板要換一個新的視窗。 */
  replaceBrokenPanel(): void
  reloadRenderers(): void
}

const FLOATING_WINDOW: BrowserWindowConstructorOptions = {
  frame: false,
  transparent: true,
  alwaysOnTop: true,
  skipTaskbar: true,
  hasShadow: false,
}

export function createDesktopWindows(deps: DesktopWindowsDeps): DesktopWindows {
  const { events } = deps
  const recoveries = new Map<WindowName, RendererRecovery>()
  let pet: BrowserWindow | null = null
  let panel: BrowserWindow | null = null

  function open(name: WindowName, options: BrowserWindowConstructorOptions): BrowserWindow {
    const window = deps.createWindow({
      ...FLOATING_WINDOW,
      ...options,
      webPreferences: {
        preload: deps.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        devTools: deps.devTools,
      },
    })
    secureRendererWindow(window, deps.page.isTrustedUrl)
    window.on('show', () => events.shown(window))
    return window
  }

  function load(name: WindowName, window: BrowserWindow): void {
    attachRecovery(name, window)
    window.loadURL(deps.page.url(name)).catch(error => console.error(`${name === 'pet' ? 'Pet' : 'Panel'} renderer load failed`, error))
  }

  function attachRecovery(label: WindowName, window: BrowserWindow): void {
    recoveries.get(label)?.dispose()
    const contents = window.webContents
    const recovery = attachRendererRecovery(contents, {
      label,
      reload: () => { if (!contents.isDestroyed()) contents.reload() },
      log: (level, message) => (level === 'error' ? console.error(message) : console.warn(message)),
      onRecovered: events.rendererRecovered,
      onGaveUp: events.rendererGaveUp,
    })
    recoveries.set(label, recovery)
    window.once('closed', () => {
      recovery.dispose()
      if (recoveries.get(label) === recovery) recoveries.delete(label)
    })
  }

  function createPet(): void {
    if (liveWindow(pet)) return
    const window = open('pet', {
      ...deps.petBounds(),
      resizable: false,
      // Windows only: a frameless window still gets WS_THICKFRAME, so DWM animates the move on grab and the pet slides a few pixels before drag tracking starts.
      thickFrame: false,
    })
    pet = window
    window.setIgnoreMouseEvents(false)
    window.once('ready-to-show', events.petReady)
    window.webContents.once('did-finish-load', events.petLoaded)
    window.webContents.on('did-start-loading', events.petPageLost)
    window.webContents.on('render-process-gone', events.petPageLost)
    window.on('close', event => {
      if (deps.isQuitting()) return
      event.preventDefault()
      events.petCloseRequested()
    })
    window.on('show', events.petVisibilityChanged)
    window.on('hide', events.petVisibilityChanged)
    window.on('closed', () => {
      // 只有仍是現役的視窗才能清掉共用狀態。
      if (pet !== window) return
      pet = null
      events.petClosed()
      panel?.close()
      events.changed()
    })
    events.petCreated()
    load('pet', window)
    events.changed()
  }

  function contentSize(window: BrowserWindow): PanelSize {
    const { width, height } = window.getContentBounds()
    return { width, height }
  }

  function createPanel(): void {
    // 可重入：第二個視窗會讓第一個渲染端變成孤兒（它的 IPC 會被當成不受信任而拒絕）。
    if (liveWindow(panel)) return
    const window = open('panel', { ...deps.panelSize(), show: false, resizable: true })
    panel = window
    window.on('hide', events.panelHidden)
    window.on('show', () => { if (liveWindow(window)) events.panelShown(contentSize(window)) })
    window.webContents.on('did-start-loading', events.panelReloading)
    // 'will-resize' (macOS / Windows) fires only for user-initiated resizes, never for setBounds.
    window.on('will-resize', events.panelWillResize)
    window.on('resize', () => { if (liveWindow(window)) events.panelResized(contentSize(window)) })
    window.on('blur', events.panelBlurred)
    window.on('closed', () => {
      if (panel !== window) return
      panel = null
      events.panelClosed()
      events.changed()
    })
    events.panelCreated()
    load('panel', window)
    events.changed()
  }

  function ensure(): boolean {
    if (!deps.isAppReady()) return false
    createPet()
    createPanel()
    return Boolean(pet && panel)
  }

  return {
    pet: () => pet,
    panel: () => panel,
    all: () => [pet, panel],
    createPet,
    createPanel,
    ensure,
    replaceBrokenPanel: () => {
      if (!recoveries.get('panel')?.state().gaveUp) return
      const broken = panel
      panel = null
      try { broken?.destroy() } catch {}
      createPanel()
    },
    reloadRenderers: () => {
      if (!ensure()) return
      for (const recovery of recoveries.values()) recovery.manualReload()
    },
  }
}
