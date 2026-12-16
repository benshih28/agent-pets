import type { PortInventoryEntry, PortInventorySnapshot } from '../src/types/local-ports.ts'
import type { PluginErrorCode } from '../src/types/plugin.ts'
import type { LocalPortTokenClaim } from './plugin-local-ports-token.ts'
import { SlidingWindowLimiter } from './sliding-window-limiter.ts'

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
  if (!context?.pluginsEnabled || !context.enabled) return 'disabled'
  return context[permission] === true ? null : 'not_permitted'
}

export function findExactEntry(snapshot: PortInventorySnapshot, claim: LocalPortTokenClaim): PortInventoryEntry | undefined {
  return snapshot.entries.find(entry => entry.pid === claim.pid && entry.port === claim.port && entry.startedAt === claim.startedAt)
}

export function consumeWindow(
  limiters: Map<string, SlidingWindowLimiter>,
  pluginId: string,
  windowMs: number,
  limit: number,
  now: number,
): boolean {
  const limiter = limiters.get(pluginId) ?? new SlidingWindowLimiter(windowMs, limit)
  limiters.set(pluginId, limiter)
  return limiter.consume(now, limit).allowed
}
