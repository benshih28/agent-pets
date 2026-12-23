import { app, BrowserWindow, MessageChannelMain, session } from 'electron'
import { isolatePluginContents, PLUGIN_WEB_PREFERENCES, PluginSessionIsolation } from './plugin-isolation.ts'
import type { MessagePortMain } from 'electron'
import { PLUGIN_IPC } from '#shared/ipc/plugin-contract.ts'
import { createPluginHostProtocolHandler } from './plugin-protocol.ts'
import { isPluginHostRequestAllowed, pluginHostAssets } from './plugin-host-assets.ts'
import { isValidPluginHostDescriptor, type PluginHostDescriptor } from './plugin-host/descriptor.ts'
import { PluginWorkerLifecycle, type PluginCrashReason, type PluginWorkerAction } from './plugin-host/worker-lifecycle.ts'
import { PluginHostMemoryMonitor, pluginHostMemoryMb } from './plugin-host-memory.ts'
import { dispatchPluginUiMessage, PluginUiMessageGuard, type PluginUiMessageResult } from './plugin-ui-messages.ts'
import { join } from 'node:path'
import { isCurrentPluginRuntimeToken, runPluginRpcForCurrentToken } from './plugin-host-token.ts'
import type { AppLocale } from '#shared/types/locale.ts'
import type { PluginDataTopic } from '#shared/types/plugin-data.ts'
import type { PluginThemeSnapshot } from '#shared/types/plugin-theme.ts'
import { isRecord } from '#shared/utils/value-guards.ts'

export type { PluginHostDescriptor }

export interface PluginHostControllerOptions {
  onRpc: (pluginId: string, request: unknown, runtimeToken?: string) => Promise<unknown> | unknown
  onPluginCrash: (pluginId: string, consecutiveCrashes: number, reason: 'host' | 'worker') => void
  onPluginReset?: (pluginId: string) => void
  getMemoryBudgetMb: (activePluginCount: number) => number
  createPluginToken: (pluginId: string) => string
  revokePluginToken: (pluginId: string, token: string) => void
  pluginRootForToken: (token: string) => string | null
  messageGuard: PluginUiMessageGuard
  now?: () => number
}

const PING_INTERVAL_MS = 10_000
const MEMORY_POLL_INTERVAL_MS = 30_000
const HOST_PARTITION = 'plugin-host'

export class PluginHostWindowController {
  private readonly onRpc: PluginHostControllerOptions['onRpc']
  private readonly onPluginCrash: PluginHostControllerOptions['onPluginCrash']
  private readonly onPluginReset: NonNullable<PluginHostControllerOptions['onPluginReset']>
  private readonly getMemoryBudgetMb: PluginHostControllerOptions['getMemoryBudgetMb']
  private readonly createPluginToken: PluginHostControllerOptions['createPluginToken']
  private readonly revokePluginToken: PluginHostControllerOptions['revokePluginToken']
  private readonly pluginRootForToken: PluginHostControllerOptions['pluginRootForToken']
  private readonly messageGuard: PluginHostControllerOptions['messageGuard']
  private readonly workers: PluginWorkerLifecycle
  private readonly sessions = new PluginSessionIsolation()
  private readonly memoryMonitor = new PluginHostMemoryMonitor()
  private hostWindow: BrowserWindow | null = null
  private hostPort: MessagePortMain | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private memoryTimer: ReturnType<typeof setInterval> | null = null
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private readonly workerRestartTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private closingIntentionally = false

  constructor(options: PluginHostControllerOptions) {
    this.onRpc = options.onRpc
    this.onPluginCrash = options.onPluginCrash
    this.onPluginReset = options.onPluginReset ?? (() => {})
    this.getMemoryBudgetMb = options.getMemoryBudgetMb
    this.createPluginToken = options.createPluginToken
    this.revokePluginToken = options.revokePluginToken
    this.pluginRootForToken = options.pluginRootForToken
    this.messageGuard = options.messageGuard
    this.workers = new PluginWorkerLifecycle({ now: options.now ?? Date.now, mintToken: pluginId => this.createPluginToken(pluginId) })
  }

  sync(enabledPlugins: readonly PluginHostDescriptor[]): void {
    this.workers.setDesired(enabledPlugins.filter(isValidPluginHostDescriptor).map(plugin => ({ ...plugin })))

    if (this.workers.desiredCount === 0) {
      this.closeHost()
      return
    }
    if (!this.hostWindow || this.hostWindow.isDestroyed()) {
      this.createHost()
      return
    }
    if (this.hostPort) this.syncWorkers()
  }

  notifySettingsChanged(pluginId: string, value: Record<string, unknown>): void {
    if (!this.workers.isDesired(pluginId) || !isRecord(value)) return
    this.post({ type: 'settings-changed', pluginId, value })
  }

  notifyThemeChanged(snapshot: PluginThemeSnapshot): void {
    if (this.workers.desiredCount === 0) return
    this.post({ type: 'theme-changed', value: snapshot })
  }

  notifyLocaleChanged(value: AppLocale): void {
    if (this.workers.desiredCount === 0) return
    this.post({ type: 'locale-changed', value })
  }

  notifyDataChanged(pluginId: string, topic: PluginDataTopic): void {
    if (this.workers.isDesired(pluginId)) this.post({ type: 'data-changed', pluginId, topic })
  }

  invokeCommand(pluginId: string, commandId: string): boolean {
    if (!this.hostPort || !this.workers.canInvoke(pluginId, commandId)) return false
    this.post({ type: 'invoke-command', pluginId, commandId })
    return true
  }

  notifyStatusChanged(pluginId: string, value: readonly unknown[]): void {
    if (!this.workers.isDesired(pluginId) || !Array.isArray(value)) return
    this.post({ type: 'status-changed', pluginId, value })
  }

  postUiMessageToWorker(pluginId: string, value: unknown): PluginUiMessageResult {
    const hostPort = this.hostPort
    const available = hostPort !== null && this.workers.currentToken(pluginId) !== null
    return dispatchPluginUiMessage({
      pluginId,
      direction: 'panel-to-worker',
      value,
      guard: this.messageGuard,
      targetAvailable: available,
      deliver: message => hostPort!.postMessage({ type: 'ui-message', pluginId, value: message }),
    })
  }

  close(): void {
    this.workers.forgetDesired()
    this.closeHost()
  }

  private createHost(): void {
    const isolated = this.sessions.isolate(HOST_PARTITION, partition => session.fromPartition(partition), {
      serve: createPluginHostProtocolHandler({ pluginRootForToken: this.pluginRootForToken, hostAssets: pluginHostAssets }),
      allows: isPluginHostRequestAllowed,
    })
    const window = new BrowserWindow({
      show: false,
      width: 1,
      height: 1,
      frame: false,
      transparent: true,
      skipTaskbar: true,
      webPreferences: {
        preload: join(__dirname, 'plugin-host-preload.js'),
        ...PLUGIN_WEB_PREFERENCES,
        partition: HOST_PARTITION,
        devTools: !app.isPackaged,
      },
    })
    this.hostWindow = window
    this.closingIntentionally = false
    this.memoryMonitor.reset()
    isolatePluginContents(window.webContents)
    window.webContents.once('did-finish-load', () => this.attachHostPort(window))
    window.webContents.on('did-start-loading', () => {
      if (this.hostWindow !== window) return
      this.run(this.workers.releaseAll())
      this.closePort()
    })
    window.webContents.on('render-process-gone', () => this.handleHostCrash(window))
    window.on('closed', () => {
      if (this.hostWindow !== window) return
      this.teardown()
      if (!this.closingIntentionally && this.workers.desiredCount > 0) {
        const pluginIds = this.workers.desiredIds()
        for (const pluginId of pluginIds) this.recordCrash(pluginId, 'host')
        if (this.workers.desiredCount > 0) this.scheduleHostRestart(pluginIds)
      }
      this.closingIntentionally = false
    })
    this.startTimers()
    void isolated
      .then(() => this.hostWindow === window ? window.loadURL('agent-pets://plugin/_host/index.html') : undefined)
      .catch(() => this.handleHostCrash(window))
  }

  private attachHostPort(window: BrowserWindow): void {
    if (this.hostWindow !== window || window.isDestroyed()) return
    this.closePort()
    const channel = new MessageChannelMain()
    this.hostPort = channel.port1
    this.hostPort.on('message', event => this.handleHostMessage(event.data))
    this.hostPort.start()
    window.webContents.postMessage(PLUGIN_IPC.hostPort.channel, null, [channel.port2])
    this.memoryMonitor.setBaseline(this.readHostMemoryMb(window))
    this.syncWorkers()
  }

  private syncWorkers(): void {
    if (!this.hostPort) return
    this.run(this.workers.reconcile())
    for (const pluginId of this.workers.desiredIds()) this.run(this.workers.start(pluginId))
  }

  // 啟動、停止、撤銷 token 與 reset 只從這裡執行。
  private run(actions: readonly PluginWorkerAction[]): void {
    for (const action of actions) {
      switch (action.type) {
        case 'stop': this.post({ type: 'stop', pluginId: action.pluginId }); break
        case 'revoke': this.revokePluginToken(action.pluginId, action.token); break
        case 'reset': this.onPluginReset(action.pluginId); break
        case 'start': this.post({ type: 'start', pluginId: action.pluginId, token: action.token, ...action.descriptor }); break
      }
    }
  }

  private handleHostMessage(value: unknown): void {
    if (!isRecord(value) || typeof value.type !== 'string' || typeof value.pluginId !== 'string'
      || !this.workers.isDesired(value.pluginId)) return
    const pluginId = value.pluginId
    switch (value.type) {
      case 'worker-started': return
      case 'worker-ready':
        this.workers.ready(pluginId)
        return
      case 'pong':
        this.workers.pong(pluginId)
        return
      case 'worker-crash':
        this.recordCrash(pluginId, 'worker')
        return
      case 'rpc': {
        const runtimeToken = this.workers.currentToken(pluginId)
        if (runtimeToken === null || !isCurrentPluginRuntimeToken(runtimeToken, value.token)) return
        const requestId = isRecord(value.request) && typeof value.request.id === 'string' ? value.request.id : ''
        const failure = { ...(requestId ? { id: requestId } : {}), ok: false, error: 'invalid_request' }
        const reply = (result: unknown) => this.post({ type: 'rpc-result', pluginId, result })
        void Promise.resolve()
          .then(() => runPluginRpcForCurrentToken(
            () => this.workers.currentToken(pluginId),
            runtimeToken,
            () => this.onRpc(pluginId, value.request, runtimeToken),
          ))
          .then(dispatch => {
            if (!dispatch.current) return
            const result = dispatch.value
            reply(requestId && isRecord(result) && result.id === requestId ? result : failure)
          })
          .catch(() => {
            if (isCurrentPluginRuntimeToken(this.workers.currentToken(pluginId), runtimeToken)) reply(failure)
          })
        return
      }
    }
  }

  private startTimers(): void {
    this.clearTimers()
    this.pingTimer = setInterval(() => this.pingWorkers(), PING_INTERVAL_MS)
    this.memoryTimer = setInterval(() => this.checkMemory(), MEMORY_POLL_INTERVAL_MS)
  }

  private pingWorkers(): void {
    if (!this.hostPort || this.workers.desiredCount === 0) return
    const now = this.workers.readNow()
    if (now === null) return
    this.post({ type: 'ping', at: now })
    for (const pluginId of this.workers.healthCheck(now)) {
      this.post({ type: 'terminate', pluginId })
      this.recordCrash(pluginId, 'worker')
    }
  }

  private checkMemory(): void {
    const window = this.hostWindow
    if (!window || window.isDestroyed() || this.workers.desiredCount === 0) return
    if (!this.memoryMonitor.isOverBudget(this.readHostMemoryMb(window), this.getMemoryBudgetMb(this.workers.desiredCount))) return
    const pluginIds = this.workers.desiredIds()
    for (const pluginId of pluginIds) this.recordCrash(pluginId, 'host')
    this.closingIntentionally = true
    window.destroy()
    this.teardown()
    if (this.workers.desiredCount > 0) this.scheduleHostRestart(pluginIds)
  }

  private readHostMemoryMb(window: BrowserWindow): number | null {
    try {
      const pid = window.webContents.getOSProcessId()
      return pluginHostMemoryMb(app.getAppMetrics().find(item => item.pid === pid)?.memory)
    } catch {
      return null
    }
  }

  private handleHostCrash(window: BrowserWindow): void {
    if (this.hostWindow !== window || window.isDestroyed()) return
    window.destroy()
  }

  // 宿主崩潰由 scheduleHostRestart 一次重建，所以只有 worker 崩潰排自己的重啟。
  private recordCrash(pluginId: string, reason: PluginCrashReason): void {
    const result = this.workers.crash(pluginId, reason)
    if (!result) return
    this.run(result.actions)
    this.onPluginCrash(pluginId, result.crash.count, reason)
    const next = this.workers.settleCrash(result.crash)
    if (next.giveUp) this.post({ type: 'terminate', pluginId })
    else if (reason === 'worker' && this.hostPort && this.workers.isDesired(pluginId)) this.scheduleWorkerRestart(pluginId, next.retryDelayMs)
  }

  private scheduleWorkerRestart(pluginId: string, delayMs: number): void {
    clearTimeout(this.workerRestartTimers.get(pluginId))
    this.workerRestartTimers.set(pluginId, setTimeout(() => {
      this.workerRestartTimers.delete(pluginId)
      if (this.hostPort) this.run(this.workers.start(pluginId))
    }, delayMs))
  }

  private scheduleHostRestart(pluginIds: readonly string[]): void {
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.closingIntentionally && this.workers.desiredCount > 0 && !this.hostWindow) this.createHost()
    }, this.workers.hostRestartDelay(pluginIds))
  }

  private post(message: unknown): void {
    try { this.hostPort?.postMessage(message) } catch {}
  }

  private closePort(): void {
    try { this.hostPort?.close() } catch {}
    this.hostPort = null
  }

  private clearTimers(): void {
    if (this.pingTimer) clearInterval(this.pingTimer)
    if (this.memoryTimer) clearInterval(this.memoryTimer)
    if (this.restartTimer) clearTimeout(this.restartTimer)
    for (const timer of this.workerRestartTimers.values()) clearTimeout(timer)
    this.workerRestartTimers.clear()
    this.pingTimer = null
    this.memoryTimer = null
    this.restartTimer = null
  }

  // 放掉宿主視窗參照、port 與計時器；視窗本身由呼叫端銷毀。
  private teardown(): void {
    this.hostWindow = null
    this.closePort()
    this.clearTimers()
  }

  private closeHost(): void {
    this.run(this.workers.shutdown())
    const window = this.hostWindow
    this.teardown()
    if (!window || window.isDestroyed()) return
    this.closingIntentionally = true
    window.close()
    if (!window.isDestroyed()) window.destroy()
  }

  handleSystemResume(): void {
    this.workers.resume()
  }

  diagnostics(): { desired: number; running: number; recentCrashes: Array<{ at: number; pluginId: string; reason: string; count: number }> } {
    return { desired: this.workers.desiredCount, running: this.workers.runningCount, recentCrashes: this.workers.recentCrashes() }
  }
}
