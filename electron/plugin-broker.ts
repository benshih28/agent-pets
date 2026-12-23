// RPC 派送：封包驗證、能力 handler、storage 與紀錄各在 plugin-broker/。
import { enabledContext } from './plugin-active-context.ts'
import { isPluginErrorCode, type PluginErrorCode } from '#shared/types/plugin-errors.ts'
import { PLUGIN_DATA_READS, type PluginDataRead } from '#shared/types/plugin-data.ts'
import { isPluginId } from '#shared/types/id-patterns.ts'
import { createBrokerHandlers, type BrokerMethodHandler } from './plugin-broker/handlers.ts'
import { PluginBrokerRecords } from './plugin-broker/records.ts'
import { parseRpcRequest } from './plugin-broker/rpc-request.ts'
import { KeyedLimiter } from './keyed-limiter.ts'
import { PluginStorageStore } from './plugin-broker/storage.ts'
import type { PluginBrokerDiagnostic, PluginBrokerLogEntry, PluginBrokerOptions, RpcResponse } from './plugin-broker/types.ts'

export { PLUGIN_LOG_MAX_ENTRIES, PLUGIN_LOG_MESSAGE_MAX_LENGTH } from './plugin-broker/records.ts'
export { PLUGIN_RPC_ID_MAX_LENGTH, PLUGIN_RPC_MAX_BYTES } from './plugin-broker/rpc-request.ts'
export { PLUGIN_STORAGE_FLUSH_DELAY_MS, PLUGIN_STORAGE_KEY_MAX_LENGTH } from './plugin-broker/storage.ts'
export type { PluginBrokerContext, PluginBrokerDiagnostic, PluginBrokerLogEntry, PluginBrokerOptions, PluginReactionRequest } from './plugin-broker/types.ts'

export const PLUGIN_DATA_READS_PER_MINUTE = 30

export class PluginBroker {
  private readonly getContext: PluginBrokerOptions['getContext']
  private readonly records: PluginBrokerRecords
  private readonly storage: PluginStorageStore
  private readonly dataReads: Readonly<Record<PluginDataRead, KeyedLimiter>>
  private readonly handlers: Readonly<Record<string, BrokerMethodHandler>>

  constructor(options: PluginBrokerOptions) {
    this.getContext = options.getContext
    this.records = new PluginBrokerRecords(options.now ?? Date.now, options.onLog)
    this.storage = new PluginStorageStore({
      userDataDirectory: options.userDataDirectory,
      diagnose: (pluginId, code, method) => this.records.diagnose(pluginId, code, method),
    })
    this.dataReads = Object.fromEntries(PLUGIN_DATA_READS
      .map(kind => [kind, new KeyedLimiter(60_000, PLUGIN_DATA_READS_PER_MINUTE)])) as Record<PluginDataRead, KeyedLimiter>
    this.handlers = createBrokerHandlers(options, this.storage, this.records, this.dataReads)
  }

  handle(pluginId: string, rawRequest: unknown): RpcResponse | { ok: false; error: PluginErrorCode } | Promise<RpcResponse | { ok: false; error: PluginErrorCode }> {
    const request = parseRpcRequest(pluginId, rawRequest, method => Object.hasOwn(this.handlers, method))
    if (!request.ok) {
      const { id, error } = request
      this.records.diagnose(pluginId, error, request.method)
      return id ? { id, ok: false, error } : { ok: false, error }
    }
    const { id, method, args } = request
    const handler = this.handlers[method]!
    const context = enabledContext(this.getContext, pluginId)
    if (context?.manifest.id !== pluginId) {
      this.records.diagnose(pluginId, 'disabled', method)
      return { id, ok: false, error: 'disabled' }
    }
    try {
      const value = handler(pluginId, context, args, method)
      const finish = (resolved: unknown): RpcResponse => {
        if (resolved && typeof resolved === 'object' && 'ok' in resolved && resolved.ok === false && 'error' in resolved) {
          const error = isPluginErrorCode(resolved.error) ? resolved.error : 'invalid_request'
          this.records.diagnose(pluginId, error, method)
          return { id, ok: false, error }
        }
        return { id, ok: true, value: resolved }
      }
      if (value && typeof value === 'object' && 'then' in value && typeof value.then === 'function') {
        return Promise.resolve(value).then(finish).catch(() => {
          this.records.diagnose(pluginId, 'invalid_request', method)
          return { id, ok: false, error: 'invalid_request' }
        })
      }
      return finish(value)
    } catch {
      this.records.diagnose(pluginId, 'invalid_request', method)
      return { id, ok: false, error: 'invalid_request' }
    }
  }

  listLogs(pluginId: string): PluginBrokerLogEntry[] {
    return this.records.listLogs(pluginId)
  }

  listDiagnostics(pluginId: string): PluginBrokerDiagnostic[] {
    return this.records.listDiagnostics(pluginId)
  }

  recordSystemDiagnostic(pluginId: string, code: PluginErrorCode, method?: string): void {
    this.records.diagnose(pluginId, code, method)
  }

  recordHostUnavailable(pluginId: string): void {
    this.records.diagnose(pluginId, 'host_unavailable', 'host.start')
  }

  flushStorage(pluginId: string): boolean {
    return isPluginId(pluginId) && this.storage.flush(pluginId)
  }

  removePlugin(pluginId: string, keepData: boolean): void {
    this.storage.remove(pluginId, keepData)
    this.records.forget(pluginId)
    this.clearPlugin(pluginId)
  }

  clearPlugin(pluginId: string): void {
    for (const limiter of Object.values(this.dataReads)) limiter.forget(pluginId)
  }

  destroy(): void {
    this.storage.destroy()
  }
}
