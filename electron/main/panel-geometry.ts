import type { Display, Rectangle } from 'electron'
import type { PanelSizeStore } from '../panel-size-store.ts'
import { PROGRAMMATIC_PANEL_RESIZE_WINDOW_MS, shouldRecordUserPanelSize } from '../plugin-panel-window.ts'
import {
  PANEL_WIDTH,
  clampPanelSize,
  clampRectToWorkArea,
  computePanelPlacement,
  effectivePanelSize,
  panelMaxSize,
  panelMinSize,
  type PanelSize,
} from '#shared/utils/panel-layout.ts'
import { QUOTA_TOOLTIP_HEADROOM_H } from '#shared/utils/pet-window-size.ts'
import { liveWindow, type WindowPair } from './window-pair.ts'

const PANEL_SETTLE_DELAY_MS = 250

export interface PanelGeometryScreen {
  getDisplayMatching(rect: Rectangle): Display
  getPrimaryDisplay(): Display
}

export interface PanelGeometryDeps {
  windows: WindowPair
  screen: PanelGeometryScreen
  createSizeStore(): PanelSizeStore
  /** Linux 沒有 `will-resize`，只能用程式設定尺寸後的時間窗來排除自己造成的 resize。 */
  supportsWillResize: boolean
  now?: () => number
}

export type PanelBounds = Rectangle

export interface PanelGeometry {
  computePanelBounds(height: number, width?: number): PanelBounds
  currentPanelSize(): PanelSize
  applyPanelWindowLimits(workArea?: Rectangle): void
  setPluginPanelWindowBounds(bounds: PanelBounds): void
  applyCurrentPanelSize(): void
  setPetContentHeight(height: number): void
  onWillResize(): void
  /** 使用者拖曳出來的尺寸才會被記住。 */
  onResized(): void
  requestPanelMinimum(size: PanelSize | null): void
  resetPanelSize(): void
  repositionVisiblePanel(): void
  dispose(): void
}

export function createPanelGeometry(deps: PanelGeometryDeps): PanelGeometry {
  const { windows, screen } = deps
  const now = deps.now ?? (() => Date.now())
  let store: PanelSizeStore | null = null
  let userSize: PanelSize | null = null
  let minimumSize: PanelSize | null = null
  let petContentHeight: number | null = null
  let settleTimer: ReturnType<typeof setTimeout> | null = null
  let programmaticUntil = 0
  let lastUserResizeAt = 0

  function sizeStore(): PanelSizeStore {
    if (!store) {
      store = deps.createSizeStore()
      userSize = store.load()
    }
    return store
  }

  function computePanelBounds(height: number, width = PANEL_WIDTH): PanelBounds {
    const pet = liveWindow(windows.pet())
    if (!pet) {
      const { workArea } = screen.getPrimaryDisplay()
      return { x: workArea.x, y: workArea.y, ...clampPanelSize({ width, height }, workArea) }
    }
    const petBounds = pet.getBounds()
    // 優先採 renderer 量到的內容高度（同時取決於寵物尺寸與狀態列數量，常數只是後備）；面板必須錨定可見的寵物而不是視窗外框，否則小尺寸時上方會懸著空隙。
    return computePanelPlacement({
      petBounds,
      petContentHeight,
      petHeadroom: QUOTA_TOOLTIP_HEADROOM_H,
      workArea: screen.getDisplayMatching(petBounds).workArea,
      width,
      height,
    })
  }

  function currentPanelSize(): PanelSize {
    sizeStore()
    return effectivePanelSize(userSize, minimumSize)
  }

  function panelWorkArea(bounds?: Rectangle): Rectangle {
    if (bounds) return screen.getDisplayMatching(bounds).workArea
    const pet = liveWindow(windows.pet())
    if (pet) return screen.getDisplayMatching(pet.getBounds()).workArea
    return screen.getPrimaryDisplay().workArea
  }

  function applyPanelWindowLimits(workArea = panelWorkArea()): void {
    const panel = liveWindow(windows.panel())
    if (!panel) return
    const min = panelMinSize(workArea)
    const max = panelMaxSize(workArea)
    panel.setResizable(true)
    panel.setMinimumSize(min.width, min.height)
    panel.setMaximumSize(max.width, max.height)
  }

  function setPluginPanelWindowBounds(bounds: PanelBounds): void {
    const panel = liveWindow(windows.panel())
    if (!panel) return
    applyPanelWindowLimits(panelWorkArea(bounds))
    programmaticUntil = now() + PROGRAMMATIC_PANEL_RESIZE_WINDOW_MS
    panel.setBounds(bounds)
  }

  function applyCurrentPanelSize(): void {
    const { width, height } = currentPanelSize()
    setPluginPanelWindowBounds(computePanelBounds(height, width))
  }

  function recordUserPanelSize(size: PanelSize): void {
    const panel = liveWindow(windows.panel())
    if (!panel) return
    const clamped = clampPanelSize(size, panelWorkArea(panel.getBounds()))
    sizeStore().save(clamped)
    userSize = clamped
    minimumSize = null
    if (settleTimer) clearTimeout(settleTimer)
    settleTimer = setTimeout(() => {
      settleTimer = null
      const window = liveWindow(windows.panel())
      if (!window?.isVisible()) return
      const bounds = window.getBounds()
      const inside = clampRectToWorkArea(bounds, screen.getDisplayMatching(bounds).workArea)
      if (inside.x !== bounds.x || inside.y !== bounds.y || inside.width !== bounds.width || inside.height !== bounds.height) {
        setPluginPanelWindowBounds(inside)
      }
    }, PANEL_SETTLE_DELAY_MS)
  }

  // 精靈／MCP 頁只能暫時提高最小值（null 釋放），不改動也不持久化使用者自己的尺寸。
  function requestPanelMinimum(size: PanelSize | null): void {
    sizeStore()
    minimumSize = size && size.height > 0 ? { width: size.width, height: size.height } : null
    repositionVisiblePanel()
  }

  function resetPanelSize(): void {
    sizeStore().save(null)
    userSize = null
    minimumSize = null
    repositionVisiblePanel()
  }

  function repositionVisiblePanel(): void {
    if (liveWindow(windows.panel())?.isVisible()) applyCurrentPanelSize()
  }

  function setPetContentHeight(height: number): void {
    if (height === petContentHeight) return
    petContentHeight = height
    repositionVisiblePanel()
  }

  function onResized(): void {
    const panel = liveWindow(windows.panel())
    if (!panel || !shouldRecordUserPanelSize({
      visible: panel.isVisible(),
      now: now(),
      supportsWillResize: deps.supportsWillResize,
      lastUserResizeAt,
      programmaticUntil,
    })) return
    const [width, height] = panel.getSize()
    recordUserPanelSize({ width, height })
  }

  function dispose(): void {
    if (settleTimer) clearTimeout(settleTimer)
    settleTimer = null
    store?.flush()
  }

  return {
    computePanelBounds,
    currentPanelSize,
    applyPanelWindowLimits,
    setPluginPanelWindowBounds,
    applyCurrentPanelSize,
    setPetContentHeight,
    onWillResize: () => { lastUserResizeAt = now() },
    onResized,
    requestPanelMinimum,
    resetPanelSize,
    repositionVisiblePanel,
    dispose,
  }
}
