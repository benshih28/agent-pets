import type { BrowserWindow, Display, Point, Rectangle } from 'electron'
import { IPC } from '#shared/ipc/contract.ts'
import { broadcast } from '../ipc/emit.ts'
import {
  EDGE_DWELL_MS,
  EDGE_REDOCK_AFTER_MS,
  EDGE_TRIGGER_DISTANCE_PX,
  clampWindowBounds,
  edgeWindowBounds,
  feetOf,
  miniWindowBounds,
  nearestEdge,
  standingAt,
  type WindowBounds,
  type WorkArea,
} from '../pet-window-mode.ts'
import type { readWindowState, writeWindowState } from '../window-state.ts'
import type { PetEdge, PetWindowMode, PetWindowModeState } from '#shared/types/pet-window.ts'
import { clampPetWindowDimension } from '#shared/utils/pet-window-size.ts'
import { liveWindow, type WindowPair } from './window-pair.ts'

// 走路與縮放事件很密集，寫檔要合併。
export const WALK_PERSIST_DELAY_MS = 2_000
export const RESIZE_PERSIST_DELAY_MS = 1_000
const EDGE_REDOCK_POLL_MS = 400
const DEFAULT_MARGIN_PX = 30

type SavedWindowState = ReturnType<typeof readWindowState>

export interface PetPlacementScreen {
  getDisplayMatching(rect: Rectangle): Display
  getAllDisplays(): Display[]
  getPrimaryDisplay(): Display
  getCursorScreenPoint(): Point
}

export interface PetPlacementDeps {
  windows: WindowPair
  screen: PetPlacementScreen
  writeWindowState: typeof writeWindowState
  edgeModeEnabled(): boolean
  hasActivePermissionRequests(): boolean
  isDragging(): boolean
  repositionPanel(): void
  onVisibilityChanged(): void
  onModeApplied(): void
  now?: () => number
}

/**
 * 寵物視窗的模式與「一般位置」。視窗實際的 bounds 恆為 `boundsForMode(模式, 一般位置, 工作區)`，
 * 所以迷你與貼邊只需要記住一般位置，展開時就會回到原處。
 */
export interface PetPlacement {
  mode(): PetWindowMode
  modeState(): PetWindowModeState
  normalBounds(): WindowBounds | null
  broadcastMode(): void
  displayForBounds(bounds: WindowBounds): Display
  restore(saved: SavedWindowState, fallbackSize: { width: number; height: number }): WindowBounds
  setNormalBounds(bounds: WindowBounds): void
  /** 迷你或貼邊時視窗本身不變，只改展開後的尺寸。 */
  resizeNormalBounds(size: { width: number; height: number }): void
  applyMode(next: PetWindowModeState): void
  /** 有待處理的權限請求時一律回到一般模式。 */
  setMode(mode: PetWindowMode): void
  toggleMini(): void
  clearEdgeDwell(): void
  scheduleEdgeRedock(): void
  scheduleEdgeDwell(): void
  rehomeForDisplayChange(): void
  persistNow(): void
  schedulePersist(delayMs: number): void
  cancelPersist(): void
  /** 還在等待合併的位置立刻寫入。 */
  flush(): void
  onPetClosed(): void
  dispose(): void
}

function boundsForMode(state: PetWindowModeState, normal: WindowBounds, workArea: WorkArea): WindowBounds {
  if (state.mode === 'mini') return miniWindowBounds(normal, workArea)
  if (state.mode === 'edge') return edgeWindowBounds(normal, workArea, state.edge)
  return normal
}

export function createPetPlacement(deps: PetPlacementDeps): PetPlacement {
  const { windows, screen } = deps
  const now = deps.now ?? (() => Date.now())
  let current: PetWindowModeState = { mode: 'normal' }
  let normal: WindowBounds | null = null
  let persistTimer: ReturnType<typeof setTimeout> | null = null
  let dwellTimer: ReturnType<typeof setTimeout> | null = null
  let redockTimer: ReturnType<typeof setInterval> | null = null

  function livePet(): BrowserWindow | null {
    return liveWindow(windows.pet())
  }

  function broadcastMode(): void {
    deps.onVisibilityChanged()
    broadcast(windows.all(), IPC.desktop.onPetWindowModeUpdated, current)
  }

  function displayForBounds(bounds: WindowBounds): Display {
    return screen.getDisplayMatching({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(1, Math.round(bounds.width)),
      height: Math.max(1, Math.round(bounds.height)),
    })
  }

  function savedDisplay(saved: SavedWindowState): Display {
    const byId = saved?.displayId === undefined ? undefined : screen.getAllDisplays().find(display => display.id === saved.displayId)
    if (byId) return byId
    if (saved?.normalBounds) return displayForBounds(saved.normalBounds)
    if (saved?.width === undefined || saved.height === undefined) return screen.getPrimaryDisplay()
    return displayForBounds({ x: saved.x, y: saved.y, width: saved.width, height: saved.height })
  }

  function restore(saved: SavedWindowState, fallbackSize: { width: number; height: number }): WindowBounds {
    // 寵物尺寸存在 renderer 的 localStorage，主行程讀不到，所以沿用隨位置一起存檔的尺寸；否則視窗一律以 1x（L）誕生，面板會對著 L 尺寸的 bounds 開啟。
    const width = saved?.width !== undefined ? clampPetWindowDimension(saved.width) : fallbackSize.width
    const height = saved?.height !== undefined ? clampPetWindowDimension(saved.height) : fallbackSize.height
    const { workArea } = savedDisplay(saved)
    const primary = screen.getPrimaryDisplay().workArea
    const wanted = saved?.normalBounds ?? (saved
      ? { x: saved.x, y: saved.y, width: saved.width ?? width, height: saved.height ?? height }
      : {
          x: primary.x + primary.width - width - DEFAULT_MARGIN_PX,
          y: primary.y + primary.height - height - DEFAULT_MARGIN_PX,
          width,
          height,
        })
    // 存檔時的螢幕可能已經拔掉，所以重新夾進目前工作區。
    normal = clampWindowBounds(wanted, workArea)
    const edge = nearestEdge(normal, workArea, EDGE_TRIGGER_DISTANCE_PX)
    const stillDocked = saved?.mode === 'edge' && deps.edgeModeEnabled() && edge !== null
      && (saved.edge === undefined || saved.edge === edge)
    current = saved?.mode === 'mini' ? { mode: 'mini' } : stillDocked ? { mode: 'edge', edge } : { mode: 'normal' }
    return boundsForMode(current, normal, workArea)
  }

  function persistNow(): void {
    const window = livePet()
    if (!window) return
    const bounds = window.getBounds()
    const display = displayForBounds(bounds)
    deps.writeWindowState({
      ...bounds,
      mode: current.mode,
      edge: current.edge,
      displayId: display.id,
      displayBounds: display.bounds,
      normalBounds: normal ?? bounds,
    })
  }

  function cancelPersist(): void {
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = null
  }

  function schedulePersist(delayMs: number): void {
    cancelPersist()
    persistTimer = setTimeout(() => {
      persistTimer = null
      persistNow()
    }, delayMs)
  }

  function flush(): void {
    if (!persistTimer) return
    cancelPersist()
    persistNow()
  }

  function applyMode(next: PetWindowModeState): void {
    const window = livePet()
    if (!window) return
    const target: PetWindowModeState = next.mode === 'edge' && !deps.edgeModeEnabled() ? { mode: 'normal' } : next
    clearEdgeDwell()
    const bounds = window.getBounds()
    // 貼邊前取視窗當下的位置，展開才會回到使用者放的地方，即使先前記錄的位置已過時。
    const source = target.mode === 'edge' && current.mode === 'normal' ? bounds : normal ?? bounds
    const { workArea } = displayForBounds(source)
    normal = clampWindowBounds(source, workArea)
    current = target
    // 貼邊把手也要能點擊與拖曳；點擊穿透只由一般模式的命中測試決定。
    window.setIgnoreMouseEvents(false)
    window.setBounds(boundsForMode(current, normal, workArea))
    deps.repositionPanel()
    persistNow()
    broadcastMode()
    deps.onModeApplied()
  }

  function setMode(mode: PetWindowMode): void {
    // A pending permission request must keep the window fully usable; the Broker is the authority.
    if (mode === 'normal' || deps.hasActivePermissionRequests()) applyMode({ mode: 'normal' })
    else if (mode === 'mini') applyMode({ mode: 'mini' })
    else if (current.mode === 'edge') applyMode(current)
  }

  function cancelEdgeRedock(): void {
    if (redockTimer) clearInterval(redockTimer)
    redockTimer = null
  }

  function clearEdgeDwell(): void {
    cancelEdgeRedock()
    if (dwellTimer) clearTimeout(dwellTimer)
    dwellTimer = null
  }

  /** 視窗目前貼著哪個螢幕的哪一邊；不在一般模式或沒有貼邊時為 null。 */
  function restingEdge(): { window: BrowserWindow; displayId: number; edge: PetEdge } | null {
    const window = livePet()
    if (!window || current.mode !== 'normal') return null
    const bounds = window.getBounds()
    const display = displayForBounds(bounds)
    const edge = nearestEdge(bounds, display.workArea, EDGE_TRIGGER_DISTANCE_PX)
    return edge ? { window, displayId: display.id, edge } : null
  }

  function scheduleEdgeRedock(): void {
    cancelEdgeRedock()
    if (!deps.edgeModeEnabled()) return
    let outsideSince: number | null = null
    redockTimer = setInterval(() => {
      const resting = deps.isDragging() ? null : restingEdge()
      if (!resting) {
        cancelEdgeRedock()
        return
      }
      const bounds = resting.window.getBounds()
      const cursor = screen.getCursorScreenPoint()
      const inside = cursor.x >= bounds.x && cursor.x <= bounds.x + bounds.width
        && cursor.y >= bounds.y && cursor.y <= bounds.y + bounds.height
      if (inside || deps.hasActivePermissionRequests()) {
        outsideSince = null
        return
      }
      outsideSince ??= now()
      if (now() - outsideSince >= EDGE_REDOCK_AFTER_MS) scheduleEdgeDwell()
    }, EDGE_REDOCK_POLL_MS)
  }

  function scheduleEdgeDwell(): void {
    clearEdgeDwell()
    const candidate = deps.edgeModeEnabled() ? restingEdge() : null
    if (!candidate) return
    dwellTimer = setTimeout(() => {
      dwellTimer = null
      const resting = restingEdge()
      if (resting?.displayId === candidate.displayId && resting.edge === candidate.edge) {
        applyMode({ mode: 'edge', edge: candidate.edge })
      }
    }, EDGE_DWELL_MS)
  }

  function rehomeForDisplayChange(): void {
    const window = livePet()
    if (!window) return
    const source = normal ?? window.getBounds()
    const { workArea } = displayForBounds(source)
    normal = clampWindowBounds(source, workArea)
    if (current.mode === 'normal') window.setIgnoreMouseEvents(false)
    window.setBounds(boundsForMode(current, normal, workArea))
    deps.repositionPanel()
    persistNow()
    broadcastMode()
  }

  function dispose(): void {
    clearEdgeDwell()
    cancelPersist()
  }

  return {
    mode: () => current.mode,
    modeState: () => current,
    normalBounds: () => normal,
    broadcastMode,
    displayForBounds,
    restore,
    setNormalBounds: bounds => { normal = bounds },
    resizeNormalBounds: size => {
      const base = normal ?? livePet()?.getBounds()
      if (base) normal = standingAt(feetOf(base), size)
    },
    applyMode,
    setMode,
    toggleMini: () => setMode(current.mode === 'mini' ? 'normal' : 'mini'),
    clearEdgeDwell,
    scheduleEdgeRedock,
    scheduleEdgeDwell,
    rehomeForDisplayChange,
    persistNow,
    schedulePersist,
    cancelPersist,
    flush,
    onPetClosed: () => {
      dispose()
      normal = null
    },
    dispose,
  }
}
