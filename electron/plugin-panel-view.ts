import { createPluginPanelProtocolHandler, type PluginProtocolRequestLike } from './plugin-protocol.ts'
import { pluginNoEgressProxy, PLUGIN_WEBRTC_IP_HANDLING_POLICY, type PluginNoEgressProxy } from './plugin-session-egress.ts'
import { PLUGIN_PANEL_API_METHODS } from './plugin-panel-view-bridge.ts'
import type { PluginPanelViewClosedEvent, PluginPanelViewCloseReason } from '../src/types/plugin.ts'
import { isIpcErrorCode, PLUGIN_PANEL_IPC_ERROR_CODES } from '../src/types/ipc.ts'
import { dispatchPluginUiMessage, PLUGIN_UI_MESSAGE_MAX_BYTES, PluginUiMessageGuard } from './plugin-ui-messages.ts'
import { IPC_CHANNELS } from './ipc/channels.ts'
import type { PluginThemeSnapshot } from '../src/types/plugin-theme.ts'
import { layoutPluginPanelView, type PluginPanelInsets, type PluginPanelSize } from './plugin-panel-window.ts'
import { isPluginId, isUuidV4 } from '../src/types/id-patterns.ts'
import { isRecord } from './value-guards.ts'
import { PLUGIN_STORAGE_DIRECTORY_NAMES } from './plugin-storage-directory.ts'

export const PLUGIN_PANEL_PARTITION_PREFIX = 'plugin-ui-'
export const PLUGIN_PANEL_MESSAGE_MAX_BYTES = PLUGIN_UI_MESSAGE_MAX_BYTES

const PANEL_ENTRY_METHODS: ReadonlySet<string> = new Set(PLUGIN_PANEL_API_METHODS)
const PANEL_ERROR_CODES: ReadonlySet<string> = new Set(PLUGIN_PANEL_IPC_ERROR_CODES)
// 面板頁呼叫的參數個數是固定的；沒列在這裡的方法不檢查個數。
const PANEL_ARG_COUNTS: Readonly<Record<string, number>> = {
  'ui.postMessage': 1, 'links.openExternal': 2, 'ports.openInBrowser': 2, 'ports.terminate': 2, 'ports.list': 0,
}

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

export interface PluginPanelViewCancelableEvent {
  preventDefault: () => void
}

export interface PluginPanelViewSession {
  protocol: {
    handle: (scheme: string, handler: (request: PluginProtocolRequestLike) => Response | Promise<Response>) => void | Promise<void>
  }
  webRequest: {
    onBeforeRequest: (
      filter: { urls: string[] },
      listener: (details: { url: string; method?: string }, callback: (decision: { cancel: boolean }) => void) => void,
    ) => void
  }
  setPermissionRequestHandler: (handler: (contents: unknown, permission: string, callback: (allowed: boolean) => void) => void) => void
  setPermissionCheckHandler: (handler: (...args: unknown[]) => boolean) => void
  setProxy: (config: PluginNoEgressProxy) => Promise<void>
  on: (event: 'will-download', listener: (event: PluginPanelViewCancelableEvent) => void) => void
}

export interface PluginPanelViewWebContents {
  setWebRTCIPHandlingPolicy: (policy: typeof PLUGIN_WEBRTC_IP_HANDLING_POLICY) => void
  setWindowOpenHandler: (handler: () => { action: 'deny' }) => void
  on: (event: string, listener: (event?: PluginPanelViewCancelableEvent) => void) => void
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

export interface PluginPanelViewParent {
  isDestroyed: () => boolean
  isVisible: () => boolean
  addChildView: (view: PluginPanelNativeView) => void
  removeChildView: (view: PluginPanelNativeView) => void
}

export interface PluginPanelViewControllerOptions {
  preloadPath: string
  tokensCss: string
  getParentWindow: () => PluginPanelViewParent | null
  createSession: (partition: string) => PluginPanelViewSession
  createView: (options: { webPreferences: PluginPanelViewWebPreferences }) => PluginPanelNativeView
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

interface ActivePanelView {
  pluginId: string
  revision: string
  token: string
  parent: PluginPanelViewParent
  view: PluginPanelNativeView
  openToken: number
  attached: boolean
  acknowledged: boolean
  ackTimeout: ReturnType<typeof setTimeout> | null
  insets: PluginPanelInsets | null
}

function isPanelEntry(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || value.startsWith('/')
    || value.includes('\\') || value.includes(':')) return false
  const segments = value.split('/')
  return segments.every(segment => segment.length > 0 && segment !== '.' && segment !== '..')
    && value.toLowerCase().endsWith('.html')
}

function safePanelUrl(urlValue: string, token: string | null): boolean {
  if (!token || !isUuidV4(token)) return false
  try {
    const url = new URL(urlValue)
    if (url.protocol !== 'agent-pets:' || url.hostname !== 'plugin' || url.username || url.password || url.port
      || url.search || url.hash || !url.pathname.startsWith('/')) return false
    const decodedSegments: string[] = []
    for (const segment of url.pathname.slice(1).split('/')) {
      let decoded: string
      try { decoded = decodeURIComponent(segment) } catch { return false }
      if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('%')) return false
      decodedSegments.push(decoded)
    }
    if (decodedSegments[0] === '_shared') return decodedSegments.length === 2 && decodedSegments[1] === 'tokens.css'
    return decodedSegments[0] === token && decodedSegments.length >= 2
  } catch {
    return false
  }
}

function isJsonValue(value: unknown, depth = 0, seen = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object' || depth > 32 || seen.has(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null) return false
  seen.add(value)
  const values = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>)
  const valid = values.length <= 50_000 && values.every(item => isJsonValue(item, depth + 1, seen))
  seen.delete(value)
  return valid
}

function errorResult(error: string): { ok: false; error: string } {
  return { ok: false, error: isIpcErrorCode(error) && PANEL_ERROR_CODES.has(error) ? error : 'invalid_request' }
}

export function pluginPanelPartition(pluginId: string, storageDirectory: string): string {
  return `${PLUGIN_PANEL_PARTITION_PREFIX}${pluginId}/${storageDirectory}`
}

function isPluginStorageDirectory(value: unknown): value is string {
  return typeof value === 'string' && PLUGIN_STORAGE_DIRECTORY_NAMES.includes(value)
}

export function isPluginPanelResourceAllowed(url: string, token: string | null, method = 'GET'): boolean {
  return method === 'GET' && safePanelUrl(url, token)
}

export class PluginPanelViewController {
  private readonly options: PluginPanelViewControllerOptions
  private readonly sessionSetups = new Map<string, Promise<void>>()
  private readonly registered = new Set<string>()
  private readonly activeTokens = new Map<string, string>()
  private active: ActivePanelView | null = null
  private generation = 0
  private lastOpenToken = 0
  private requestSequence = 0

  constructor(options: PluginPanelViewControllerOptions) {
    this.options = options
  }

  async open(descriptor: PluginPanelViewDescriptor): Promise<{ ok: true; value: { opened: true; openToken: number } } | { ok: false; error: string }> {
    if (!isRecord(descriptor) || !isPluginId(descriptor.pluginId)
      || !isPanelEntry(descriptor.entry) || !isPluginStorageDirectory(descriptor.storageDirectory)
      || typeof descriptor.revision !== 'string' || !Number.isSafeInteger(descriptor.openToken)
      || (descriptor.openToken as number) <= this.lastOpenToken || !isValidBounds(descriptor.bounds)) return errorResult('invalid_request')
    const parent = this.options.getParentWindow()
    if (!parent || parent.isDestroyed()) return errorResult('disabled')
    if (!parent.isVisible()) return errorResult('panel_unavailable')
    const openToken = descriptor.openToken as number
    this.lastOpenToken = openToken
    this.close('replaced')
    const generation = this.generation

    const pluginId = descriptor.pluginId
    const partition = pluginPanelPartition(pluginId, descriptor.storageDirectory)
    try {
      await this.sessionSetup(partition, pluginId)
    } catch {
      return errorResult('disabled')
    }
    if (generation !== this.generation) return errorResult('disabled')

    let token: string
    try { token = this.options.createToken(pluginId) } catch { return errorResult('disabled') }
    if (!isUuidV4(token)) {
      try { this.options.revokeToken(pluginId, token) } catch {}
      return errorResult('disabled')
    }

    let view: PluginPanelNativeView | null = null
    try {
      this.activeTokens.set(pluginId, token)
      view = this.options.createView({
        webPreferences: {
          preload: this.options.preloadPath,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webviewTag: false,
          webSecurity: true,
          partition,
          devTools: false,
        },
      })
      const active: ActivePanelView = {
        pluginId, revision: descriptor.revision, token, parent, view, openToken, attached: false, acknowledged: false, ackTimeout: null, insets: null,
      }
      this.active = active
      view.setBounds(descriptor.bounds)
      view.setVisible(false)
      parent.addChildView(view)
      active.attached = true
      this.configureWebContents(active)
      // 宿主要等 open() 回傳後才會送 bounds，所以載入期間另外計時，避免主程序忙碌時把正常載入的面板誤關。
      this.armAckTimeout(active, this.options.loadTimeoutMs ?? 15_000)
      const entry = descriptor.entry.split('/').map(segment => encodeURIComponent(segment)).join('/')
      await view.webContents.loadURL(`agent-pets://plugin/${token}/${entry}`)
      if (this.active !== active) return errorResult('disabled')
      if (!active.acknowledged) this.armAckTimeout(active, this.options.ackTimeoutMs ?? 2_000)
      return { ok: true, value: { opened: true, openToken } }
    } catch {
      const active = this.active
      if (active?.view === view) {
        this.close('load_failed', openToken)
        return errorResult('panel_load_failed')
      }
      try {
        const contents = view?.webContents
        if (contents && !contents.isDestroyed()) contents.destroy()
      } catch {}
      try { this.options.revokeToken(pluginId, token) } catch {}
      return errorResult('disabled')
    }
  }

  close(reason: PluginPanelViewCloseReason = 'closed', openToken?: number): void {
    if (openToken === undefined || openToken === this.lastOpenToken) this.generation += 1
    const active = this.active
    if (!active || (openToken !== undefined && active.openToken !== openToken)) return
    this.active = null
    if (active.ackTimeout) clearTimeout(active.ackTimeout)
    active.ackTimeout = null
    this.activeTokens.delete(active.pluginId)
    try { this.options.revokeToken(active.pluginId, active.token) } catch {}
    try { active.view.setVisible(false) } catch {}
    if (active.attached) {
      try { active.parent.removeChildView(active.view) } catch {}
      active.attached = false
    }
    try {
      if (!active.view.webContents.isDestroyed()) active.view.webContents.destroy()
    } catch {}
    try { this.options.onClosed?.({ pluginId: active.pluginId, openToken: active.openToken, reason }) } catch {}
  }

  setBounds(openToken: number, bounds: { x: number; y: number; width: number; height: number }): boolean {
    const active = this.active
    if (!active || active.openToken !== openToken || !isValidBounds(bounds)) return false
    if (active.parent.isDestroyed() || (!active.parent.isVisible() && !active.acknowledged)) {
      this.close('renderer_unavailable', openToken)
      return false
    }
    if (!active.parent.isVisible()) {
      try { active.view.setVisible(false) } catch {}
      return false
    }
    active.view.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    })
    if (!active.acknowledged) {
      active.acknowledged = true
      if (active.ackTimeout) clearTimeout(active.ackTimeout)
      active.ackTimeout = null
    }
    active.view.setVisible(true)
    return true
  }

  setLayout(openToken: number, insets: PluginPanelInsets, windowSize: PluginPanelSize): boolean {
    const active = this.active
    if (!active || active.openToken !== openToken) return false
    active.insets = insets
    return this.applyLayout(active, windowSize)
  }

  relayout(windowSize: PluginPanelSize): void {
    const active = this.active
    if (active?.insets) this.applyLayout(active, windowSize)
  }

  // 尺寸暫時不合法只隱藏內容、保留插件狀態；真正無法顯示時交給 ack timeout 與視窗隱藏事件關閉。
  private applyLayout(active: ActivePanelView, windowSize: PluginPanelSize): boolean {
    const bounds = active.insets ? layoutPluginPanelView(active.insets, windowSize) : null
    if (!bounds) {
      try { active.view.setVisible(false) } catch {}
      return false
    }
    return this.setBounds(active.openToken, bounds)
  }

  // 尚未完成握手的面板沒有可還原的畫面，所以關閉；已顯示的只暫停，由 relayout 還原。
  onPanelWindowHidden(): void {
    const active = this.active
    if (!active) return
    if (!active.acknowledged) {
      this.close('hidden')
      return
    }
    try { active.view.setVisible(false) } catch {}
  }

  onPanelRendererReload(): void {
    this.close('renderer_unavailable')
  }

  closeIfNotAllowed(isAllowed: (pluginId: string, revision: string) => boolean): void {
    if (this.active && !isAllowed(this.active.pluginId, this.active.revision)) this.close('disabled')
  }

  closeForPlugin(pluginId: string): void {
    if (this.active?.pluginId === pluginId) this.close('disabled')
  }

  canOpenToken(openToken: number): boolean {
    return Number.isSafeInteger(openToken) && openToken > this.lastOpenToken
  }

  postMessage(pluginId: string, data: unknown): { ok: true; value: { delivered: boolean } } | { ok: false; error: string } {
    const active = this.active
    const available = Boolean(active && active.pluginId === pluginId && !active.view.webContents.isDestroyed())
    return dispatchPluginUiMessage({
      pluginId,
      direction: 'worker-to-panel',
      value: data,
      guard: this.options.messageGuard,
      targetAvailable: available,
      deliver: value => active!.view.webContents.send(IPC_CHANNELS.pluginPanelUiMessage, value),
    })
  }

  notifyThemeChanged(snapshot: PluginThemeSnapshot): void {
    const contents = this.active?.view.webContents
    if (!contents || contents.isDestroyed()) return
    try { contents.send(IPC_CHANNELS.pluginPanelThemeChanged, snapshot) } catch {}
  }

  // 其他寄件者一律 null。
  initialTheme(sender: unknown): PluginThemeSnapshot | null {
    const active = this.active
    if (!active || active.view.webContents !== sender || active.view.webContents.isDestroyed()) return null
    return this.options.getThemeSnapshot?.() ?? null
  }

  activePluginId(): string | null {
    return this.active?.pluginId ?? null
  }

  async handleApiRequest(sender: unknown, method: unknown, args: unknown): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
    const active = this.active
    if (!active || active.view.webContents !== sender || active.view.webContents.isDestroyed()) return errorResult('not_permitted')
    if (typeof method !== 'string' || !PANEL_ENTRY_METHODS.has(method)
      || !Array.isArray(args) || args.length > 32 || !isJsonValue(args)) return errorResult('not_permitted')
    const expectedArgs = PANEL_ARG_COUNTS[method]
    if (expectedArgs !== undefined && args.length !== expectedArgs) return errorResult('invalid_request')
    let serialized: string
    try { serialized = JSON.stringify(method === 'ui.postMessage' ? args[0] : args) } catch { return errorResult('invalid_request') }
    if (Buffer.byteLength(serialized, 'utf8') > PLUGIN_PANEL_MESSAGE_MAX_BYTES) return errorResult('too_large')
    const id = `panel-${++this.requestSequence}`
    try {
      const response = await this.options.onApiRequest(active.pluginId, { id, method, args })
      if (!isRecord(response) || typeof response.ok !== 'boolean') return errorResult('invalid_request')
      if (!response.ok) return errorResult(typeof response.error === 'string' ? response.error : 'invalid_request')
      return { ok: true, value: response.value }
    } catch {
      return errorResult('disabled')
    }
  }

  private armAckTimeout(active: ActivePanelView, timeoutMs: number): void {
    if (active.ackTimeout) clearTimeout(active.ackTimeout)
    active.ackTimeout = setTimeout(() => {
      if (this.active === active && !active.acknowledged) this.close('renderer_unavailable', active.openToken)
    }, timeoutMs)
  }

  // 每個分割區只註冊一次 protocol；Electron 對同一個 scheme 的第二次註冊會丟錯。只有註冊前（setProxy）失敗才允許重試。
  private sessionSetup(partition: string, pluginId: string): Promise<void> {
    const existing = this.sessionSetups.get(partition)
    if (existing) return existing
    const setup = this.configureSession(partition, pluginId)
    this.sessionSetups.set(partition, setup)
    setup.catch(() => {
      if (this.sessionSetups.get(partition) === setup && !this.registered.has(partition)) this.sessionSetups.delete(partition)
    })
    return setup
  }

  private async configureSession(partition: string, pluginId: string): Promise<void> {
    const pluginSession = this.options.createSession(partition)
    await pluginSession.setProxy(await pluginNoEgressProxy())
    this.registered.add(partition)
    const protocolHandler = createPluginPanelProtocolHandler({
      pluginRootForToken: this.options.pluginRootForToken,
      tokensCss: this.options.tokensCss,
    })
    const protocolResult = pluginSession.protocol.handle('agent-pets', request => protocolHandler(request))
    if (protocolResult && typeof (protocolResult as Promise<void>).catch === 'function') {
      void (protocolResult as Promise<void>).catch(() => {})
    }
    pluginSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    pluginSession.setPermissionCheckHandler(() => false)
    pluginSession.on('will-download', event => event.preventDefault())
    pluginSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      const blocked = !isPluginPanelResourceAllowed(details.url, this.activeTokens.get(pluginId) ?? null, details.method ?? 'GET')
      if (blocked) {
        try { this.options.onBlockedRequest?.(details.url) } catch {}
      }
      callback({ cancel: blocked })
    })
  }

  private configureWebContents(active: ActivePanelView): void {
    const contents = active.view.webContents
    contents.setWebRTCIPHandlingPolicy(PLUGIN_WEBRTC_IP_HANDLING_POLICY)
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    for (const eventName of ['will-navigate', 'will-redirect', 'will-attach-webview'] as const) {
      contents.on(eventName, event => event?.preventDefault())
    }
    contents.on('render-process-gone', () => {
      if (this.active === active) this.close('renderer_crashed', active.openToken)
    })
    contents.on('destroyed', () => {
      if (this.active === active) this.close('destroyed', active.openToken)
    })
  }
}

function isValidBounds(value: unknown): value is { x: number; y: number; width: number; height: number } {
  if (!isRecord(value)) return false
  const { x, y, width, height } = value
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number'
    || ![x, y, width, height].every(Number.isFinite)) return false
  return width >= 1 && height >= 1 && width <= 4_000 && height <= 4_000
}
