import type { ElectronAPI } from '#shared/ipc/contract.ts'

// 唯一讀取 window.electronAPI 的模組（eslint 強制）；其餘畫面端程式由此取得後端。
// 用模組變數而不是 provide/inject：Pinia store 與元件外的 composable 也要能取用。
let api: ElectronAPI | undefined

/** 沒有注入時（純瀏覽器預覽、測試）回傳 undefined。 */
export function backend(): ElectronAPI | undefined {
  return api
}

export function installBackend(next: ElectronAPI | undefined): void {
  api = next
}

export function installWindowBackend(): void {
  installBackend(window.electronAPI)
}
