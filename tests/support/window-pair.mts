import type { BrowserWindow } from 'electron'
import type { WindowPair } from '../../electron/main/window-pair.ts'

/** 測試可以直接改 `pet`／`panel` 來模擬視窗關閉或重建。 */
export function fakeWindowPair(windows: { pet?: BrowserWindow | null; panel?: BrowserWindow | null }): WindowPair {
  return {
    pet: () => windows.pet ?? null,
    panel: () => windows.panel ?? null,
    all: () => [windows.pet ?? null, windows.panel ?? null],
  }
}
