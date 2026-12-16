import type { LocalPortEntry, LocalPortSnapshot, PortInventoryEntry, PortInventorySnapshot } from '../src/types/local-ports.ts'
import type { PluginErrorCode } from '../src/types/plugin.ts'
import { PORT_INVENTORY_CACHE_TTL_MS, type PortInventoryListOptions } from './port-inventory.ts'
import { createLocalPortTokenSigner, type LocalPortTokenSigner } from './plugin-local-ports-token.ts'
import type { SlidingWindowLimiter } from './sliding-window-limiter.ts'
import {
  consumeWindow,
  findExactEntry,
  localPortsGateError,
  type LocalPortsPermission,
  type PluginLocalPortsContext,
} from './plugin-local-ports-shared.ts'
import {
  PluginLocalPortTerminator,
  type PluginPortTerminateResult,
  type PluginPortTerminatorOptions,
} from './plugin-local-ports-terminate.ts'

export const PLUGIN_LOCAL_PORTS_WINDOW_MS = 60_000
// 快取存活 5 秒，所以同一個插件在一個視窗內最多只可能看到 60 s ÷ 5 s 份不同的快照。
export const PLUGIN_LOCAL_PORTS_LIST_PER_WINDOW = Math.floor(PLUGIN_LOCAL_PORTS_WINDOW_MS / PORT_INVENTORY_CACHE_TTL_MS)
export const PLUGIN_LOCAL_PORTS_OPEN_PER_WINDOW = 5

export type { PluginLocalPortsContext }

export interface PluginLocalPortsControllerOptions {
  getContext: (pluginId: string) => PluginLocalPortsContext | null
  inventory: { list(options?: PortInventoryListOptions): Promise<PortInventorySnapshot> }
  ownPids: () => Iterable<number>
  ownPorts: () => Iterable<number>
  openExternal: (url: string) => Promise<void>
  terminate?: Pick<PluginPortTerminatorOptions, 'processControl' | 'confirm' | 'audit' | 'sleep'>
  signer?: LocalPortTokenSigner
  now?: () => number
}

export type PluginLocalPortsResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: PluginErrorCode }

export class PluginLocalPortsController {
  private readonly options: PluginLocalPortsControllerOptions
  private readonly signer: LocalPortTokenSigner
  private readonly listLimiters = new Map<string, SlidingWindowLimiter>()
  private readonly openLimiters = new Map<string, SlidingWindowLimiter>()
  private readonly terminator: PluginLocalPortTerminator | null

  constructor(options: PluginLocalPortsControllerOptions) {
    this.options = options
    this.signer = options.signer ?? createLocalPortTokenSigner()
    this.terminator = options.terminate
      ? new PluginLocalPortTerminator({
        getContext: options.getContext,
        inventory: options.inventory,
        ownPids: options.ownPids,
        ownPorts: options.ownPorts,
        signer: this.signer,
        now: options.now,
        ...options.terminate,
      })
      : null
  }

  async list(pluginId: string): Promise<PluginLocalPortsResult<LocalPortSnapshot>> {
    const gateError = this.gate(pluginId, 'list')
    if (gateError) return { ok: false, error: gateError }
    const issuedAt = this.now()
    if (!consumeWindow(this.listLimiters, pluginId, PLUGIN_LOCAL_PORTS_WINDOW_MS, PLUGIN_LOCAL_PORTS_LIST_PER_WINDOW, issuedAt)) return { ok: false, error: 'rate_limited' }
    const snapshot = await this.captureSnapshot()
    if (!snapshot) return { ok: false, error: 'port_inventory_unavailable' }
    return {
      ok: true,
      value: {
        entries: snapshot.entries.map(entry => this.toPluginEntry(pluginId, entry, issuedAt)),
        truncated: snapshot.truncated,
        capturedAt: snapshot.capturedAt,
        platformSupport: snapshot.platformSupport,
      },
    }
  }

  async openInBrowser(pluginId: string, id: unknown, userActivated: unknown): Promise<PluginLocalPortsResult<{ opened: true }>> {
    if (userActivated !== true) return { ok: false, error: 'denied' }
    const gateError = this.gate(pluginId, 'openInBrowser')
    if (gateError) return { ok: false, error: gateError }
    const verified = this.signer.verify(pluginId, id, this.now())
    if (!verified.ok) return verified
    const snapshot = await this.captureSnapshot()
    if (!snapshot) return { ok: false, error: 'port_inventory_unavailable' }
    const entry = findExactEntry(snapshot, verified.claim)
    if (!entry) return { ok: false, error: 'entry_stale' }
    if (!this.isOpenable(entry)) return { ok: false, error: 'not_openable' }
    if (!consumeWindow(this.openLimiters, pluginId, PLUGIN_LOCAL_PORTS_WINDOW_MS, PLUGIN_LOCAL_PORTS_OPEN_PER_WINDOW, this.now())) return { ok: false, error: 'rate_limited' }
    try {
      await this.options.openExternal(entry.ipv4 === true ? `http://127.0.0.1:${entry.port}/` : `http://[::1]:${entry.port}/`)
      return { ok: true, value: { opened: true } }
    } catch {
      return { ok: false, error: 'host_unavailable' }
    }
  }

  async terminate(pluginId: string, id: unknown, userActivated: unknown): Promise<PluginPortTerminateResult> {
    return this.terminator?.terminate(pluginId, id, userActivated) ?? { ok: false, error: 'not_permitted' }
  }

  clearPlugin(pluginId: string): void {
    this.listLimiters.delete(pluginId)
    this.openLimiters.delete(pluginId)
    this.terminator?.clearPlugin(pluginId)
  }

  clear(): void {
    this.listLimiters.clear()
    this.openLimiters.clear()
    this.terminator?.clear()
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private gate(pluginId: string, permission: LocalPortsPermission): PluginErrorCode | null {
    const error = localPortsGateError(this.options.getContext(pluginId), permission)
    if (error === 'disabled') this.clearPlugin(pluginId)
    return error
  }

  private async captureSnapshot(): Promise<PortInventorySnapshot | null> {
    try { return await this.options.inventory.list() } catch { return null }
  }

  private toPluginEntry(pluginId: string, entry: PortInventoryEntry, issuedAt: number): LocalPortEntry {
    return {
      id: this.signer.sign(pluginId, { pid: entry.pid, port: entry.port, startedAt: entry.startedAt }, issuedAt),
      port: entry.port,
      bind: entry.bind,
      processName: entry.processName,
      pid: entry.pid,
      ownedByCurrentUser: entry.ownedByCurrentUser,
      via: entry.via,
      startedAt: entry.startedAt,
      knownService: entry.knownService,
    }
  }

  private isOpenable(entry: PortInventoryEntry): boolean {
    if (!entry.ownedByCurrentUser || entry.pid === null || entry.knownService !== null) return false
    if (entry.bind !== 'loopback' && entry.bind !== 'all') return false
    return !new Set(this.options.ownPids()).has(entry.pid) && !new Set(this.options.ownPorts()).has(entry.port)
  }
}
