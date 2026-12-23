export const PLUGIN_ERROR_CODES = Object.freeze([
  'not_permitted', 'rate_limited', 'invalid_request', 'too_large', 'timeout', 'host_not_allowed', 'disabled',
  'queue_full', 'duplicate', 'not_found', 'too_many_enabled', 'host_unavailable', 'too_many_redirects',
  'secret_unavailable', 'secret_not_found', 'settings_invalid', 'schedule_invalid', 'agent_status_unavailable', 'denied',
  'port_inventory_unavailable', 'entry_stale', 'not_openable', 'process_protected',
] as const)

export type PluginErrorCode = typeof PLUGIN_ERROR_CODES[number]

const pluginErrorCodeSet: ReadonlySet<string> = new Set(PLUGIN_ERROR_CODES)
export function isPluginErrorCode(value: unknown): value is PluginErrorCode {
  return typeof value === 'string' && pluginErrorCodeSet.has(value)
}
