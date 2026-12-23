import type { BrowserWindow, View, WebContentsView } from 'electron'
import { IPC } from '#shared/ipc/contract.ts'
import { PANEL_BLUR_HIDE_DELAY_MS, shouldHidePanelOnBlur } from '#shared/utils/panel-layout.ts'
import { emit } from '../ipc/emit.ts'
import type { DesktopWindows } from './desktop-windows.ts'
import { liveWindow } from './window-pair.ts'
import type { WindowVisibility } from './window-visibility.ts'

export type PanelView = 'sessions' | 'settings' | 'restore'

const REVEAL_FRAME_TIMEOUT_MS = 400

export interface WindowPresenceDeps {
  windows: DesktopWindows
  visibility: Pick<WindowVisibility, 'forgetAutoHidden' | 'isPanelDisplayFullscreen'>
  /** 全螢幕迴避開啟時，macOS 顯示寵物不能搶焦點，否則會離開別的 app 的全螢幕 Space。 */
  showPetInactive(): boolean
  isDialogOpen(): boolean
  /** 面板要對著完整的寵物開啟。 */
  expandDockedPet(): void
  applyPanelSize(): void
  closePluginView(reason: 'closed' | 'hidden'): void
  isPluginView(view: View): view is WebContentsView
  onChanged(): void
}

/** 使用者看到或看不到哪些視窗：顯示、隱藏、失焦收起，以及釘選與對話框鎖。 */
export interface WindowPresence {
  /** 寵物視窗存在且顯示中；托盤、權限熱鍵與插件通知都以此為準。 */
  isPetVisible(): boolean
  showPet(): void
  hidePet(): void
  showPanel(view?: PanelView, pluginViewPluginId?: string): void
  hidePanel(): void
  togglePanel(): void
  setBlurLock(lock: { pinned?: boolean; modal?: boolean }): void
  onPanelBlurred(): void
  onPanelClosed(): void
  dispose(): void
}

export function createWindowPresence(deps: WindowPresenceDeps): WindowPresence {
  const { windows, visibility } = deps
  let blurTimer: ReturnType<typeof setTimeout> | null = null
  let pinned = false
  let modalOpen = false
  let revealSequence = 0

  function cancelBlurHide(): void {
    if (blurTimer) clearTimeout(blurTimer)
    blurTimer = null
  }

  function showPet(): void {
    if (!windows.ensure()) return
    const pet = windows.pet()
    if (!pet) return
    visibility.forgetAutoHidden('pet')
    if (pet.isMinimized()) pet.restore()
    if (deps.showPetInactive()) {
      pet.showInactive()
    } else {
      pet.show()
      pet.focus()
    }
    deps.onChanged()
  }

  function hidePet(): void {
    cancelBlurHide()
    visibility.forgetAutoHidden('pet')
    visibility.forgetAutoHidden('panel')
    windows.panel()?.hide()
    windows.pet()?.hide()
    deps.onChanged()
  }

  // 宿主與插件子視圖的新 frame 不一定同時送達，插件晚到時只看得到內容區底色（閃一下）；呼叫端先以透明度 0 顯示，這裡等可見的畫面都送出第一個 frame（或逾時）才顯示。
  function revealAfterFirstFrame(panel: BrowserWindow): void {
    const sequence = ++revealSequence
    const contents = [panel.webContents, ...panel.contentView.children
      .filter(deps.isPluginView)
      .filter(view => view.getVisible())
      .map(view => view.webContents)]
    const waiting = new Set(contents)
    const finish = () => {
      clearTimeout(timer)
      for (const item of contents) {
        try { if (!item.isDestroyed()) item.endFrameSubscription() } catch {}
      }
      if (sequence === revealSequence && !panel.isDestroyed()) panel.setOpacity(1)
    }
    const painted = (item: (typeof contents)[number]) => {
      if (waiting.delete(item) && waiting.size === 0) finish()
    }
    const timer = setTimeout(() => {
      waiting.clear()
      finish()
    }, REVEAL_FRAME_TIMEOUT_MS)
    for (const item of contents) {
      try {
        item.beginFrameSubscription(false, () => painted(item))
      } catch {
        painted(item)
      }
    }
  }

  function announceOpened(view: PanelView, pluginViewPluginId?: string): void {
    const panel = windows.panel()
    emit(panel, IPC.windowControls.onPanelOpened, { restore: view === 'restore' })
    if (view !== 'settings') return
    emit(panel, IPC.windowControls.onPanelOpenSettings)
    if (pluginViewPluginId) emit(panel, IPC.pluginFeed.onPanelOpenPluginView, pluginViewPluginId)
  }

  function showPanel(view: PanelView = 'sessions', pluginViewPluginId?: string): void {
    if (!windows.ensure()) return
    windows.replaceBrokenPanel()
    const panel = windows.panel()
    if (!panel) return
    if (view !== 'restore') deps.closePluginView(panel.isVisible() ? 'closed' : 'hidden')
    cancelBlurHide()
    visibility.forgetAutoHidden('panel')
    deps.expandDockedPet()
    showPet()
    deps.applyPanelSize()
    const wasHidden = !panel.isVisible()
    if (!wasHidden) revealSequence += 1
    panel.setOpacity(wasHidden ? 0 : 1)
    // An explicit user action must stay keyboard-usable even when fullscreen exclusion is enabled; the macOS Space policy still decides which Space it occupies.
    panel.show()
    panel.focus()
    if (wasHidden) revealAfterFirstFrame(panel)
    const announce = () => announceOpened(view, pluginViewPluginId)
    if (panel.webContents.isLoading()) panel.webContents.once('did-finish-load', announce)
    else announce()
  }

  function hidePanel(): void {
    visibility.forgetAutoHidden('panel')
    windows.panel()?.hide()
  }

  function onPanelBlurred(): void {
    // 點寵物時焦點會在 'panel-toggle' 送達前先移到寵物視窗；這裡若收起，toggle 就會再打開它，點寵物便永遠關不掉面板。
    if (!shouldHidePanelOnBlur({
      dialogOpen: deps.isDialogOpen(),
      petFocused: windows.pet()?.isFocused() ?? false,
      pinned,
      modalOpen,
    })) return
    cancelBlurHide()
    blurTimer = setTimeout(() => {
      blurTimer = null
      const panel = liveWindow(windows.panel())
      if (!panel || panel.isFocused() || !panel.isVisible() || pinned || modalOpen) return
      // Let the Win32 detector classify an external fullscreen transition before treating the blur as a click-away; this preserves the marker needed to restore an open panel.
      if (visibility.isPanelDisplayFullscreen()) return
      hidePanel()
    }, PANEL_BLUR_HIDE_DELAY_MS)
  }

  return {
    isPetVisible: () => liveWindow(windows.pet())?.isVisible() === true,
    showPet,
    hidePet,
    showPanel,
    hidePanel,
    togglePanel: () => {
      if (liveWindow(windows.panel())?.isVisible()) hidePanel()
      else showPanel('restore')
    },
    setBlurLock: lock => {
      pinned = lock.pinned ?? pinned
      modalOpen = lock.modal ?? modalOpen
    },
    onPanelBlurred,
    onPanelClosed: () => {
      cancelBlurHide()
      modalOpen = false
    },
    dispose: cancelBlurHide,
  }
}
