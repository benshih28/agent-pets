import type { BrowserWindow } from 'electron'

const PACKAGED_ORIGIN = 'agent-pets://app'

export interface RendererPage {
  /** 只有這個頁面是受信任的渲染端；插件頁與其他協定路由都不是。 */
  isTrustedUrl(rawUrl: string): boolean
  origin(): string | null
  url(window: 'pet' | 'panel'): string
}

/** 開發伺服器網址只在未打包時有效。 */
export function createRendererPage(devServerUrl: string | undefined, isPackaged: boolean): RendererPage {
  const devUrl = devServerUrl && !isPackaged ? devServerUrl : null

  return {
    isTrustedUrl(rawUrl) {
      try {
        const candidate = new URL(rawUrl)
        if (devUrl) return candidate.origin === new URL(devUrl).origin
        return candidate.protocol === 'agent-pets:'
          && candidate.hostname === 'app'
          && candidate.pathname === '/index.html'
      } catch {
        return false
      }
    },
    origin() {
      if (!devUrl) return PACKAGED_ORIGIN
      try {
        return new URL(devUrl).origin
      } catch {
        return null
      }
    },
    url: window => `${devUrl ?? `${PACKAGED_ORIGIN}/index.html`}${window === 'panel' ? '#panel' : ''}`,
  }
}

export function secureRendererWindow(window: Pick<BrowserWindow, 'webContents'>, isTrustedUrl: (url: string) => boolean): void {
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, url) => {
    if (!isTrustedUrl(url)) event.preventDefault()
  })
  window.webContents.on('will-redirect', (event, url) => {
    if (!isTrustedUrl(url)) event.preventDefault()
  })
  window.webContents.on('will-attach-webview', event => {
    event.preventDefault()
  })
}
