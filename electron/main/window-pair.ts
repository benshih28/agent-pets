import type { BrowserWindow } from 'electron'

/** 其他服務看到的視窗：只能讀取，建立與銷毀只在 `desktop-windows.ts`。 */
export interface WindowPair {
  pet(): BrowserWindow | null
  panel(): BrowserWindow | null
  all(): readonly (BrowserWindow | null)[]
}

export function liveWindow(window: BrowserWindow | null): BrowserWindow | null {
  return window && !window.isDestroyed() ? window : null
}
