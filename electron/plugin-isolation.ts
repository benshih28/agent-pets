// 插件頁面的隔離：Worker 宿主與面板共用同一份 session、webContents 與 webPreferences 限制。
import type { PluginProtocolRequestLike } from './plugin-protocol.ts'
import { pluginNoEgressProxy, PLUGIN_WEBRTC_IP_HANDLING_POLICY, type PluginNoEgressProxy } from './plugin-session-egress.ts'

export interface CancelableEvent {
  preventDefault: () => void
}

interface PermissionSession {
  setPermissionRequestHandler: (handler: (contents: unknown, permission: string, callback: (allowed: boolean) => void) => void) => void
  setPermissionCheckHandler: (handler: (...args: unknown[]) => boolean) => void
}

export interface PluginSession extends PermissionSession {
  protocol: {
    handle: (scheme: string, handler: (request: PluginProtocolRequestLike) => Response | Promise<Response>) => void | Promise<void>
  }
  webRequest: {
    onBeforeRequest: (
      filter: { urls: string[] },
      listener: (details: { url: string; method?: string }, callback: (decision: { cancel: boolean }) => void) => void,
    ) => void
  }
  setProxy: (config: PluginNoEgressProxy) => Promise<void>
  on: (event: 'will-download', listener: (event: CancelableEvent) => void) => void
}

type Prevents<Event extends string> = (event: Event, listener: (event: CancelableEvent) => void) => void

export interface PluginWebContents {
  setWebRTCIPHandlingPolicy: (policy: typeof PLUGIN_WEBRTC_IP_HANDLING_POLICY) => void
  setWindowOpenHandler: (handler: () => { action: 'deny' }) => void
  on: Prevents<'will-navigate'> & Prevents<'will-redirect'> & Prevents<'will-attach-webview'>
}

export const PLUGIN_WEB_PREFERENCES = Object.freeze({
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  webviewTag: false,
  webSecurity: true,
})

export interface PluginSessionRules {
  serve: (request: PluginProtocolRequestLike) => Response | Promise<Response>
  allows: (url: string, method: string) => boolean
}

export function denySessionPermissions(session: PermissionSession): void {
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.setPermissionCheckHandler(() => false)
}

export function isolatePluginContents(contents: PluginWebContents): void {
  contents.setWebRTCIPHandlingPolicy(PLUGIN_WEBRTC_IP_HANDLING_POLICY)
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const prevent = (event: CancelableEvent): void => event.preventDefault()
  contents.on('will-navigate', prevent)
  contents.on('will-redirect', prevent)
  contents.on('will-attach-webview', prevent)
}

/**
 * 不變量：每個分割區恰好設定一次，而且載入任何頁面前要先等 `isolate()` 完成。
 * Electron 對同一個 scheme 的第二次註冊會丟錯，所以只有註冊前（setProxy）失敗才允許重試。
 */
export class PluginSessionIsolation {
  private readonly setups = new Map<string, Promise<void>>()

  isolate(partition: string, createSession: (partition: string) => PluginSession, rules: PluginSessionRules): Promise<void> {
    const existing = this.setups.get(partition)
    if (existing) return existing
    const proxied = (async () => {
      const session = createSession(partition)
      await session.setProxy(await pluginNoEgressProxy())
      return session
    })()
    const setup = proxied.then(session => configure(session, rules))
    this.setups.set(partition, setup)
    proxied.catch(() => { this.setups.delete(partition) })
    return setup
  }
}

function configure(session: PluginSession, rules: PluginSessionRules): void {
  void Promise.resolve(session.protocol.handle('agent-pets', rules.serve)).catch(() => {})
  denySessionPermissions(session)
  session.on('will-download', event => event.preventDefault())
  session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    callback({ cancel: !rules.allows(details.url, details.method ?? 'GET') })
  })
}
