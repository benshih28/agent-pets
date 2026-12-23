import type { PluginSession, PluginWebContents } from '../plugin-isolation.ts'
import type { PluginPanelViewClosedEvent } from '#shared/types/plugin.ts'
import type { PluginThemeSnapshot } from '#shared/types/plugin-theme.ts'
import type { PluginUiMessageGuard } from '../plugin-ui-messages.ts'

export interface PluginPanelViewDescriptor {
  pluginId: string
  entry: string
  /** `pluginStorageDirectoryName(manifest)`：面板分割區與儲存目錄同一個鍵，能列出連接埠的版本與能連網的版本不共用瀏覽器儲存。 */
  storageDirectory: string
  revision: string
  openToken: number
  bounds: { x: number; y: number; width: number; height: number }
}

export interface PluginPanelViewWebPreferences {
  preload: string
  sandbox: true
  contextIsolation: true
  nodeIntegration: false
  webviewTag: false
  webSecurity: true
  partition: string
  devTools: false
}

export type PluginPanelViewSession = PluginSession

export interface PluginPanelViewWebContents extends PluginWebContents {
  on: PluginWebContents['on'] & ((event: 'render-process-gone' | 'destroyed', listener: () => void) => void)
  loadURL: (url: string) => Promise<void>
  send: (channel: string, ...args: unknown[]) => void
  destroy: () => void
  isDestroyed: () => boolean
}

export interface PluginPanelNativeView {
  webContents: PluginPanelViewWebContents
  setBounds: (bounds: { x: number; y: number; width: number; height: number }) => void
  setVisible: (visible: boolean) => void
}

/** `View` 是實際建立的原生 view；父視窗只收得到同一種。 */
export interface PluginPanelViewParent<View = PluginPanelNativeView> {
  isDestroyed: () => boolean
  isVisible: () => boolean
  addChildView: (view: View) => void
  removeChildView: (view: View) => void
}

export interface PluginPanelViewControllerOptions<View extends PluginPanelNativeView = PluginPanelNativeView> {
  preloadPath: string
  tokensCss: string
  getParentWindow: () => PluginPanelViewParent<View> | null
  createSession: (partition: string) => PluginPanelViewSession
  createView: (options: { webPreferences: PluginPanelViewWebPreferences }) => View
  createToken: (pluginId: string) => string
  revokeToken: (pluginId: string, token: string) => void
  pluginRootForToken: (token: string) => string | null
  messageGuard: PluginUiMessageGuard
  onApiRequest: (pluginId: string, request: { id: string; method: string; args: unknown[] }) => unknown | Promise<unknown>
  getThemeSnapshot?: () => PluginThemeSnapshot | null
  onClosed?: (event: PluginPanelViewClosedEvent) => void
  onBlockedRequest?: (url: string) => void
  ackTimeoutMs?: number
  loadTimeoutMs?: number
}
