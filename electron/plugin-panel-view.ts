import { createPluginPanelProtocolHandler } from './plugin-protocol.ts'
import { isolatePluginContents, PLUGIN_WEB_PREFERENCES, PluginSessionIsolation } from './plugin-isolation.ts'
import type { PluginPanelResult, PluginPanelViewCloseReason } from '#shared/types/plugin.ts'
import { dispatchPluginUiMessage } from './plugin-ui-messages.ts'
import { PLUGIN_IPC } from '#shared/ipc/plugin-contract.ts'
import type { AppLocale } from '#shared/types/locale.ts'
import type { PluginDataTopic } from '#shared/types/plugin-data.ts'
import type { PluginThemeSnapshot } from '#shared/types/plugin-theme.ts'
import { layoutPluginPanelView, type PluginPanelInsets, type PluginPanelSize } from './plugin-panel-window.ts'
import { isPluginId, isUuidV4 } from '#shared/types/id-patterns.ts'
import { isRecord } from '#shared/utils/value-guards.ts'
import { PluginPanelOpenSequence } from './plugin-panel/open-sequence.ts'
import {
  checkPanelApiCall, errorResult, isPanelEntry, isPluginPanelResourceAllowed, isValidBounds, pluginPanelPartition,
} from './plugin-panel/policy.ts'
import type { PluginPanelNativeView, PluginPanelViewControllerOptions, PluginPanelViewDescriptor, PluginPanelViewParent } from './plugin-panel/types.ts'

export { isPluginPanelResourceAllowed, PLUGIN_PANEL_MESSAGE_MAX_BYTES, PLUGIN_PANEL_PARTITION_PREFIX, pluginPanelPartition } from './plugin-panel/policy.ts'
export type * from './plugin-panel/types.ts'

interface ActivePanelView<View extends PluginPanelNativeView> {
  pluginId: string
  revision: string
  token: string
  parent: PluginPanelViewParent<View>
  view: View
  openToken: number
  attached: boolean
  acknowledged: boolean
  ackTimeout: ReturnType<typeof setTimeout> | null
  insets: PluginPanelInsets | null
}

export class PluginPanelViewController<View extends PluginPanelNativeView = PluginPanelNativeView> {
  private readonly options: PluginPanelViewControllerOptions<View>
  private readonly sessions = new PluginSessionIsolation()
  private readonly sequence = new PluginPanelOpenSequence()
  /** 每個插件只留最近一次安裝的瀏覽器儲存。 */
  private readonly partitions = new Map<string, string>()
  private active: ActivePanelView<View> | null = null
  private requestSequence = 0

  constructor(options: PluginPanelViewControllerOptions<View>) {
    this.options = options
  }

  async open(descriptor: PluginPanelViewDescriptor): Promise<PluginPanelResult<{ opened: true; openToken: number }>> {
    if (!isRecord(descriptor) || !isPluginId(descriptor.pluginId)
      || !isPanelEntry(descriptor.entry)
      || typeof descriptor.revision !== 'string' || !descriptor.revision || !Number.isSafeInteger(descriptor.openToken)
      || !this.sequence.canAccept(descriptor.openToken as number) || !isValidBounds(descriptor.bounds)) return errorResult('invalid_request')
    const parent = this.options.getParentWindow()
    if (!parent || parent.isDestroyed()) return errorResult('disabled')
    if (!parent.isVisible()) return errorResult('panel_unavailable')
    const openToken = descriptor.openToken as number
    this.sequence.accept(openToken)
    this.close('replaced')
    const isStillWanted = this.sequence.snapshot()

    const pluginId = descriptor.pluginId
    const partition = pluginPanelPartition(pluginId, descriptor.revision)
    try {
      await this.isolateSession(partition, pluginId)
    } catch {
      return errorResult('disabled')
    }
    if (!isStillWanted()) return errorResult('disabled')
    this.forgetOtherInstallations(pluginId, partition)

    let token: string
    try { token = this.options.createToken(pluginId, descriptor.revision) } catch { return errorResult('disabled') }
    if (!isUuidV4(token)) {
      try { this.options.revokeToken(pluginId, token) } catch {}
      return errorResult('disabled')
    }

    let view: View | null = null
    try {
      view = this.options.createView({
        webPreferences: {
          preload: this.options.preloadPath,
          ...PLUGIN_WEB_PREFERENCES,
          partition,
          devTools: false,
        },
      })
      const active: ActivePanelView<View> = {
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
    this.sequence.invalidate(openToken)
    const active = this.active
    if (!active || (openToken !== undefined && active.openToken !== openToken)) return
    this.active = null
    if (active.ackTimeout) clearTimeout(active.ackTimeout)
    active.ackTimeout = null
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
  private applyLayout(active: ActivePanelView<View>, windowSize: PluginPanelSize): boolean {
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
    return this.sequence.canAccept(openToken)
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
      deliver: value => active!.view.webContents.send(PLUGIN_IPC.uiMessage.channel, value),
    })
  }

  notifyThemeChanged(snapshot: PluginThemeSnapshot): void {
    this.sendToActive(PLUGIN_IPC.themeChanged.channel, snapshot)
  }

  notifyLocaleChanged(value: AppLocale): void {
    this.sendToActive(PLUGIN_IPC.localeChanged.channel, value)
  }

  notifyDataChanged(pluginId: string, topic: PluginDataTopic): void {
    if (this.active?.pluginId === pluginId) this.sendToActive(PLUGIN_IPC.dataChanged.channel, topic)
  }

  private sendToActive(channel: string, value: unknown): void {
    const contents = this.active?.view.webContents
    if (!contents || contents.isDestroyed()) return
    try { contents.send(channel, value) } catch {}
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
    const call = checkPanelApiCall(method, args)
    if (!call.ok) return call
    const id = `panel-${++this.requestSequence}`
    try {
      const response = await this.options.onApiRequest(active.pluginId, { id, method: call.method, args: call.args })
      if (!isRecord(response) || typeof response.ok !== 'boolean') return errorResult('invalid_request')
      if (!response.ok) return errorResult(typeof response.error === 'string' ? response.error : 'invalid_request')
      return { ok: true, value: response.value }
    } catch {
      return errorResult('disabled')
    }
  }

  private armAckTimeout(active: ActivePanelView<View>, timeoutMs: number): void {
    if (active.ackTimeout) clearTimeout(active.ackTimeout)
    active.ackTimeout = setTimeout(() => {
      if (this.active === active && !active.acknowledged) this.close('renderer_unavailable', active.openToken)
    }, timeoutMs)
  }

  private forgetOtherInstallations(pluginId: string, partition: string): void {
    const last = this.partitions.get(pluginId)
    this.partitions.set(pluginId, partition)
    if (last === undefined || last === partition) return
    try { void this.options.createSession(last).clearStorageData().catch(() => {}) } catch {}
  }

  private isolateSession(partition: string, pluginId: string): Promise<void> {
    return this.sessions.isolate(partition, this.options.createSession, {
      serve: createPluginPanelProtocolHandler({
        pluginRootForToken: this.options.pluginRootForToken,
        tokensCss: this.options.tokensCss,
      }),
      allows: (url, method) => {
        const token = this.active?.pluginId === pluginId ? this.active.token : null
        const allowed = isPluginPanelResourceAllowed(url, token, method)
        if (!allowed) {
          try { this.options.onBlockedRequest?.(url) } catch {}
        }
        return allowed
      },
    })
  }

  private configureWebContents(active: ActivePanelView<View>): void {
    const contents = active.view.webContents
    isolatePluginContents(contents)
    contents.on('render-process-gone', () => {
      if (this.active === active) this.close('renderer_crashed', active.openToken)
    })
    contents.on('destroyed', () => {
      if (this.active === active) this.close('destroyed', active.openToken)
    })
  }
}
