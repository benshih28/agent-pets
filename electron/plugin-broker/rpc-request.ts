import type { PluginErrorCode } from '#shared/types/plugin-errors.ts'
import { isPluginId } from '#shared/types/id-patterns.ts'
import { isRecord } from '#shared/utils/value-guards.ts'
import { isJsonValue } from '../plugin-json-value.ts'

export const PLUGIN_RPC_MAX_BYTES = 256 * 1024
export const PLUGIN_RPC_ID_MAX_LENGTH = 64

export type ParsedRpcRequest =
  | { ok: true; id: string; method: string; args: unknown[] }
  | { ok: false; id: string | null; error: PluginErrorCode; method?: string }

export function parseRpcRequest(pluginId: string, raw: unknown, isKnownMethod: (method: string) => boolean): ParsedRpcRequest {
  const id = isRecord(raw) && typeof raw.id === 'string' && raw.id.length <= PLUGIN_RPC_ID_MAX_LENGTH ? raw.id : null
  if (!isPluginId(pluginId) || !isRecord(raw)) return { ok: false, id: null, error: 'invalid_request' }
  let serialized: string
  try { serialized = JSON.stringify(raw) } catch { return { ok: false, id, error: 'invalid_request' } }
  const method = typeof raw.method === 'string' ? raw.method : undefined
  if (Buffer.byteLength(serialized, 'utf8') > PLUGIN_RPC_MAX_BYTES) return { ok: false, id, error: 'too_large', method }
  if (!isJsonValue(raw) || !id
    || Object.keys(raw).some(key => !['id', 'method', 'args'].includes(key))
    || method === undefined || !isKnownMethod(method)
    || !Array.isArray(raw.args) || raw.args.length > 32) return { ok: false, id, error: 'invalid_request', method }
  return { ok: true, id, method, args: raw.args }
}
