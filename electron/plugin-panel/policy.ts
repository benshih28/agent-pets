// 面板的純規則：描述子、網址、邊界與 API 呼叫的驗證。
import { pluginPanelMethod } from '../plugin-panel-view-bridge.ts'
import { type IpcErrorCode, isIpcErrorCode, PLUGIN_PANEL_IPC_ERROR_CODES } from '#shared/types/ipc.ts'
import { isUuidV4 } from '#shared/types/id-patterns.ts'
import { isRecord } from '#shared/utils/value-guards.ts'
import { PLUGIN_UI_MESSAGE_MAX_BYTES } from '../plugin-ui-messages.ts'
import { parsePluginUrl } from '../plugin-url.ts'
import { isJsonValue } from '../plugin-json-value.ts'

export const PLUGIN_PANEL_PARTITION_PREFIX = 'plugin-ui-'
export const PLUGIN_PANEL_MESSAGE_MAX_BYTES = PLUGIN_UI_MESSAGE_MAX_BYTES

const PANEL_ERROR_CODES: ReadonlySet<string> = new Set(PLUGIN_PANEL_IPC_ERROR_CODES)

export function isPanelEntry(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || value.startsWith('/')
    || value.includes('\\') || value.includes(':')) return false
  const segments = value.split('/')
  return segments.every(segment => segment.length > 0 && segment !== '.' && segment !== '..')
    && value.toLowerCase().endsWith('.html')
}

function safePanelUrl(urlValue: string, token: string | null): boolean {
  if (!token || !isUuidV4(token)) return false
  const segments = parsePluginUrl(urlValue)?.segments
  if (!segments) return false
  if (segments[0] === '_shared') return segments.length === 2 && segments[1] === 'tokens.css'
  return segments[0] === token && segments.length >= 2
}

export function errorResult(error: string): { ok: false; error: IpcErrorCode } {
  return { ok: false, error: isIpcErrorCode(error) && PANEL_ERROR_CODES.has(error) ? error : 'invalid_request' }
}

/** 每次安裝各用一個分割區：頁面寫進瀏覽器儲存的資料，不會留給權限不同的下一個版本。 */
export function pluginPanelPartition(pluginId: string, revision: string): string {
  return `${PLUGIN_PANEL_PARTITION_PREFIX}${pluginId}/${revision}`
}

export function isPluginPanelResourceAllowed(url: string, token: string | null, method = 'GET'): boolean {
  return method === 'GET' && safePanelUrl(url, token)
}

export function isValidBounds(value: unknown): value is { x: number; y: number; width: number; height: number } {
  if (!isRecord(value)) return false
  const { x, y, width, height } = value
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number'
    || ![x, y, width, height].every(Number.isFinite)) return false
  return width >= 1 && height >= 1 && width <= 4_000 && height <= 4_000
}

export function checkPanelApiCall(method: unknown, args: unknown):
  | { ok: true; method: string; args: unknown[] }
  | { ok: false; error: IpcErrorCode } {
  const row = pluginPanelMethod(method)
  if (typeof method !== 'string' || !row || !Array.isArray(args)) return errorResult('not_permitted')
  if (args.length > 32 || !isJsonValue(args)) return errorResult('invalid_request')
  if (row.args !== undefined && args.length !== row.args) return errorResult('invalid_request')
  let serialized: string
  try { serialized = JSON.stringify(method === 'ui.postMessage' ? args[0] : args) } catch { return errorResult('invalid_request') }
  if (Buffer.byteLength(serialized, 'utf8') > PLUGIN_PANEL_MESSAGE_MAX_BYTES) return errorResult('too_large')
  return { ok: true, method, args }
}
