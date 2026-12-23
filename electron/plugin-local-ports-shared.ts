import { isPluginActive } from './plugin-active-context.ts'
import type { PortInventoryEntry, PortInventorySnapshot } from '#shared/types/local-ports.ts'
import type { PluginErrorCode } from '#shared/types/plugin-errors.ts'
import type { LocalPortTokenClaim } from './plugin-local-ports-token.ts'

export interface PluginLocalPortsContext {
  enabled: boolean
  pluginsEnabled: boolean
  list: boolean
  openInBrowser: boolean
  terminate?: boolean
}

export type LocalPortsPermission = 'list' | 'openInBrowser' | 'terminate'

// 閘門的唯一定義：停用與權限不足分開回報，呼叫端只在 disabled 時清除該插件的限流與冷卻狀態。
export function localPortsGateError(context: PluginLocalPortsContext | null, permission: LocalPortsPermission): PluginErrorCode | null {
  if (!isPluginActive(context)) return 'disabled'
  return context[permission] === true ? null : 'not_permitted'
}

export function findExactEntry(snapshot: PortInventorySnapshot, claim: LocalPortTokenClaim): PortInventoryEntry | undefined {
  return snapshot.entries.find(entry => entry.pid === claim.pid && entry.port === claim.port && entry.startedAt === claim.startedAt)
}
