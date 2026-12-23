// 「前景視窗算不算全螢幕」的純規則；量測由 windows-fullscreen-detector 負責。

export interface WindowsRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface WindowsFullscreenWindowSnapshot {
  processId: number
  ownProcessId: number
  visible: boolean
  minimized: boolean
  cloaked: boolean
  frameBounds: WindowsRect
  monitorBounds: WindowsRect
  style: number
}

const FULLSCREEN_EDGE_TOLERANCE_PX = 1
const WS_CHILD = 0x40000000
const WS_CAPTION = 0x00c00000
const WS_THICKFRAME = 0x00040000
function isFiniteRect(rect: WindowsRect): boolean {
  return [rect.left, rect.top, rect.right, rect.bottom].every(value => Number.isFinite(value))
}

function edgesMatch(left: WindowsRect, right: WindowsRect): boolean {
  return Math.abs(left.left - right.left) <= FULLSCREEN_EDGE_TOLERANCE_PX
    && Math.abs(left.top - right.top) <= FULLSCREEN_EDGE_TOLERANCE_PX
    && Math.abs(left.right - right.right) <= FULLSCREEN_EDGE_TOLERANCE_PX
    && Math.abs(left.bottom - right.bottom) <= FULLSCREEN_EDGE_TOLERANCE_PX
}

// A normal maximized window ends at rcWork (below the taskbar) and keeps caption/frame styles, so it does not qualify.
export function isExternalFullscreenWindow(
  snapshot: WindowsFullscreenWindowSnapshot,
): boolean {
  if (snapshot.processId === snapshot.ownProcessId) return false
  if (!snapshot.visible || snapshot.minimized || snapshot.cloaked) return false
  if (!isFiniteRect(snapshot.frameBounds) || !isFiniteRect(snapshot.monitorBounds)) return false
  if (snapshot.frameBounds.right <= snapshot.frameBounds.left
    || snapshot.frameBounds.bottom <= snapshot.frameBounds.top
    || snapshot.monitorBounds.right <= snapshot.monitorBounds.left
    || snapshot.monitorBounds.bottom <= snapshot.monitorBounds.top) return false

  const style = snapshot.style >>> 0
  if ((style & WS_CHILD) !== 0) return false
  if ((style & WS_CAPTION) !== 0 || (style & WS_THICKFRAME) !== 0) return false
  return edgesMatch(snapshot.frameBounds, snapshot.monitorBounds)
}
