// 每個插件各一份有上限的 log 與 diagnostic 紀錄。
import { readClock } from '../read-clock.ts'
import type { PluginErrorCode } from '#shared/types/plugin-errors.ts'
import { isPluginId } from '#shared/types/id-patterns.ts'
import type { PluginBrokerDiagnostic, PluginBrokerLogEntry } from './types.ts'
import { singleLineText } from '#shared/utils/plain-text.ts'

export const PLUGIN_LOG_MESSAGE_MAX_LENGTH = 1_000
export const PLUGIN_LOG_MAX_ENTRIES = 200

function normalizeLogText(value: unknown): string | null {
  let text: string
  if (typeof value === 'string') text = value
  else if (value === null || typeof value === 'boolean' || typeof value === 'number') text = String(value)
  else {
    try { text = JSON.stringify(value) } catch { return null }
  }
  if (typeof text !== 'string') return null
  const normalized = singleLineText(text)
  return normalized.length <= PLUGIN_LOG_MESSAGE_MAX_LENGTH ? normalized : normalized.slice(0, PLUGIN_LOG_MESSAGE_MAX_LENGTH)
}

function append<T>(records: Map<string, T[]>, pluginId: string, entry: T): void {
  const list = records.get(pluginId) ?? []
  list.push(entry)
  while (list.length > PLUGIN_LOG_MAX_ENTRIES) list.shift()
  records.set(pluginId, list)
}

function copy<T extends object>(records: Map<string, T[]>, pluginId: string): T[] {
  return isPluginId(pluginId) ? (records.get(pluginId) ?? []).map(entry => ({ ...entry })) : []
}

export class PluginBrokerRecords {
  private readonly logs = new Map<string, PluginBrokerLogEntry[]>()
  private readonly diagnostics = new Map<string, PluginBrokerDiagnostic[]>()
  private readonly now: () => number
  private readonly onLog?: (pluginId: string, entry: PluginBrokerLogEntry) => void

  constructor(now: () => number, onLog?: (pluginId: string, entry: PluginBrokerLogEntry) => void) {
    this.now = now
    this.onLog = onLog
  }

  /** `values` 是插件傳來的參數列表；任一項無法轉成文字就整筆不記。 */
  log(pluginId: string, level: PluginBrokerLogEntry['level'], values: readonly unknown[]): boolean {
    const texts = values.map(normalizeLogText)
    if (texts.some(text => text === null)) return false
    const entry: PluginBrokerLogEntry = { at: this.safeNow(), level, message: texts.join(' ').slice(0, PLUGIN_LOG_MESSAGE_MAX_LENGTH) }
    append(this.logs, pluginId, entry)
    try { this.onLog?.(pluginId, entry) } catch {}
    return true
  }

  diagnose(pluginId: string, code: PluginErrorCode, method?: string): void {
    if (!isPluginId(pluginId)) return
    append(this.diagnostics, pluginId, { at: this.safeNow(), code, ...(method ? { method: method.slice(0, 64) } : {}) })
  }

  listLogs(pluginId: string): PluginBrokerLogEntry[] {
    return copy(this.logs, pluginId)
  }

  listDiagnostics(pluginId: string): PluginBrokerDiagnostic[] {
    return copy(this.diagnostics, pluginId)
  }

  forget(pluginId: string): void {
    this.logs.delete(pluginId)
    this.diagnostics.delete(pluginId)
  }

  private safeNow(): number {
    return readClock(this.now) ?? Date.now()
  }
}
