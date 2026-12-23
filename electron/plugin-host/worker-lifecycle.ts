// Worker 生命週期的狀態轉移：只改自己的狀態並回傳要做的動作，不碰 Electron 與計時器。
import { readClock } from '../read-clock.ts'
import { isUuidV4 } from '#shared/types/id-patterns.ts'
import { needsWorkerRestart, type PluginHostDescriptor } from './descriptor.ts'
import { PluginHostFailureTracker, pluginHostRetryDelay, shouldRetryPluginHost } from '../plugin-host-recovery.ts'

export const PLUGIN_PONG_TIMEOUT_MS = 30_000
const MAX_CRASH_LOG = 50

export type PluginCrashReason = 'host' | 'worker'

export type PluginWorkerAction =
  | { type: 'stop'; pluginId: string }
  | { type: 'revoke'; pluginId: string; token: string }
  | { type: 'reset'; pluginId: string }
  | { type: 'start'; pluginId: string; token: string; descriptor: PluginHostDescriptor }

export interface PluginCrash {
  pluginId: string
  count: number
  reason: PluginCrashReason
}

export interface PluginCrashRecord {
  at: number
  pluginId: string
  reason: PluginCrashReason
  count: number
}

interface Worker {
  descriptor: PluginHostDescriptor
  token: string
  lastPongAt: number
  startedAt: number
  receivedPong: boolean
  ready: boolean
}

export interface PluginWorkerLifecycleOptions {
  now: () => number
  mintToken: (pluginId: string) => string
}

// 不變量：worker 只在 exit() 離開 running，所以每個 token 恰好撤銷一次、同時恰好 reset 一次。
export class PluginWorkerLifecycle {
  private readonly desired = new Map<string, PluginHostDescriptor>()
  private readonly running = new Map<string, Worker>()
  private readonly failures: PluginHostFailureTracker
  private readonly crashLog: PluginCrashRecord[] = []
  private readonly options: PluginWorkerLifecycleOptions

  constructor(options: PluginWorkerLifecycleOptions) {
    this.options = options
    this.failures = new PluginHostFailureTracker(options.now)
  }

  get desiredCount(): number {
    return this.desired.size
  }

  get runningCount(): number {
    return this.running.size
  }

  desiredIds(): string[] {
    return [...this.desired.keys()]
  }

  isDesired(pluginId: string): boolean {
    return this.desired.has(pluginId)
  }


  /** 唯一的「有效 token」定義：收得到 RPC、送得出結果的條件。 */
  currentToken(pluginId: string): string | null {
    return this.desired.has(pluginId) ? this.running.get(pluginId)?.token ?? null : null
  }

  canInvoke(pluginId: string, commandId: string): boolean {
    return Boolean(this.running.get(pluginId)?.ready && this.desired.get(pluginId)?.commandIds?.includes(commandId))
  }

  setDesired(descriptors: readonly PluginHostDescriptor[]): void {
    this.desired.clear()
    for (const descriptor of descriptors) this.desired.set(descriptor.id, descriptor)
  }

  forgetDesired(): void {
    this.desired.clear()
  }

  /** 停掉多餘或過期的。要先執行完撤銷，再逐一 start()，舊 token 才不會與新 token 並存。 */
  reconcile(): PluginWorkerAction[] {
    const actions: PluginWorkerAction[] = []
    for (const [pluginId, worker] of this.running) {
      const next = this.desired.get(pluginId)
      if (next && !needsWorkerRestart(worker.descriptor, next)) continue
      actions.push({ type: 'stop', pluginId }, ...this.exit(pluginId))
      if (!next) this.failures.clear(pluginId)
    }
    return actions
  }

  /** 單一插件的啟動路徑；不在 desired、已在執行或拿不到 token 時什麼都不做。 */
  start(pluginId: string): PluginWorkerAction[] {
    const descriptor = this.desired.get(pluginId)
    const now = this.readNow()
    if (!descriptor || now === null || this.running.has(pluginId)) return []
    let token: string
    try { token = this.options.mintToken(pluginId) } catch { return [] }
    if (!isUuidV4(token)) return []
    this.running.set(pluginId, { descriptor, token, lastPongAt: now, startedAt: now, receivedPong: false, ready: false })
    return [{ type: 'start', pluginId, token, descriptor }]
  }

  /** 宿主頁面重新載入：worker 全部消失，但不算崩潰。 */
  releaseAll(): PluginWorkerAction[] {
    return [...this.running.keys()].flatMap(pluginId => this.exit(pluginId))
  }

  shutdown(): PluginWorkerAction[] {
    const actions = this.releaseAll()
    this.failures.clear()
    return actions
  }

  ready(pluginId: string): void {
    const worker = this.running.get(pluginId)
    if (worker) worker.ready = true
  }

  pong(pluginId: string): void {
    const worker = this.running.get(pluginId)
    const now = this.readNow()
    if (!worker || now === null) return
    worker.lastPongAt = now
    worker.receivedPong = true
  }

  // Pongs from before sleep look hours old; a wake-up must not kill healthy plugins or count as failure.
  resume(): void {
    const now = this.readNow()
    if (now === null) return
    for (const worker of this.running.values()) worker.lastPongAt = now
    this.failures.clear()
  }

  /** 回傳 pong 逾時的插件，順便讓健康夠久的插件清掉失敗紀錄。 */
  healthCheck(now: number): string[] {
    const timedOut: string[] = []
    for (const [pluginId, worker] of this.running) {
      if (now - worker.lastPongAt >= PLUGIN_PONG_TIMEOUT_MS) timedOut.push(pluginId)
      else this.failures.resetAfterHealthyRuntime(pluginId, worker.startedAt, worker.receivedPong)
    }
    return timedOut
  }

  /**
   * 記一次崩潰。呼叫端要在通報 `crash` 之後再呼叫 `settleCrash`：通報可能改變 desired。
   * 宿主崩潰連尚未啟動的插件也算一次；worker 崩潰只算執行中的。
   */
  crash(pluginId: string, reason: PluginCrashReason): { actions: PluginWorkerAction[]; crash: PluginCrash } | null {
    if (!this.desired.has(pluginId)) return null
    const running = this.running.has(pluginId)
    if (reason === 'worker' && !running) return null
    const actions: PluginWorkerAction[] = running ? this.exit(pluginId) : [{ type: 'reset', pluginId }]
    const count = this.failures.record(pluginId)
    this.crashLog.push({ at: this.readNow() ?? 0, pluginId, reason, count })
    if (this.crashLog.length > MAX_CRASH_LOG) this.crashLog.shift()
    return { actions, crash: { pluginId, count, reason } }
  }

  settleCrash({ pluginId, count }: PluginCrash): { giveUp: true } | { giveUp: false; retryDelayMs: number } {
    if (shouldRetryPluginHost(count)) return { giveUp: false, retryDelayMs: pluginHostRetryDelay(count) }
    this.desired.delete(pluginId)
    return { giveUp: true }
  }

  hostRestartDelay(pluginIds: readonly string[]): number {
    return pluginHostRetryDelay(pluginIds.reduce((maximum, id) => Math.max(maximum, this.failures.count(id)), 1))
  }

  recentCrashes(): PluginCrashRecord[] {
    return this.crashLog.map(entry => ({ ...entry }))
  }

  readNow(): number | null {
    return readClock(this.options.now)
  }

  private exit(pluginId: string): PluginWorkerAction[] {
    const worker = this.running.get(pluginId)
    if (!worker) return []
    this.running.delete(pluginId)
    return [{ type: 'revoke', pluginId, token: worker.token }, { type: 'reset', pluginId }]
  }
}
