import type { IpcErrorCode } from '#shared/types/ipc.ts'
import { isPluginErrorCode } from '#shared/types/plugin-errors.ts'
import { isPluginId, isSafeItemId } from '#shared/types/id-patterns.ts'
import { isPlainRecord } from '#shared/utils/value-guards.ts'

export const isPluginPanelPluginId = isPluginId

export const isPluginPanelNotificationId = isSafeItemId

export function isPluginPanelPreferencePatch(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false
  const keys = Object.keys(value)
  if (keys.length > 16) return false
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8') <= 16 * 1024
  } catch {
    return false
  }
}

export function isPluginPanelInstallConfirmation(
  token: unknown,
  acceptAdditionalPermissions: unknown,
  acceptSignatureChange: unknown,
): token is string {
  return typeof token === 'string' && token.length > 0 && token.length <= 128
    && typeof acceptAdditionalPermissions === 'boolean'
    && typeof acceptSignatureChange === 'boolean'
}

export function pluginPanelErrorCode(error: unknown): IpcErrorCode {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'unsafe_file') {
    return 'preferences_unsafe'
  }
  if (error && typeof error === 'object' && 'code' in error && isPluginErrorCode(error.code)
    && ['secret_unavailable', 'secret_not_found', 'settings_invalid', 'too_large', 'not_permitted'].includes(error.code)) {
    return error.code
  }
  if (error && typeof error === 'object' && 'code' in error && error.code === 'catalog_url_invalid') return 'catalog_url_invalid'
  if (error instanceof TypeError) return 'invalid_request'
  return 'plugin_action_failed'
}
