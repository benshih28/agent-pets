import type { PluginFeedItem, PluginLocalizedText } from '#shared/types/plugin.ts'
import type { PluginErrorCode } from '#shared/types/plugin-errors.ts'

export interface PluginFeedGlobalState {
  pluginsEnabled: boolean
  dndEnabled: boolean
  rateLimitPer10Min?: number
}

export interface PluginFeedPluginState {
  enabled: boolean
  muted: boolean
  targetPetId?: string | null
  rateLimitPer10Min?: number
  name: PluginLocalizedText
}

export interface PluginFeedControllerOptions {
  emit: (item: PluginFeedItem) => void
  onNotificationsChanged?: (unreadCount: number) => void
  isPetVisible: () => boolean
  getGlobalState: () => PluginFeedGlobalState
  getPluginState: (pluginId: string) => PluginFeedPluginState | null
  isLinkHostAllowed: (pluginId: string, host: string) => boolean
  resolveIconUrl?: (pluginId: string, relativePath: string) => string | null
  now?: () => number
  createId?: () => string
}

export interface PluginFeedNotification {
  item: PluginFeedItem
  read: boolean
}

export type PluginFeedSubmitResult =
  | { accepted: true; itemId: string; queued: number; delivery: 'bubble' | 'center' }
  | {
    accepted: false
    error: PluginErrorCode
    itemId?: string
    queued?: number
    retryAfterMs?: number
  }

export type PluginFeedRateResult =
  | { allowed: true }
  | { allowed: false; error: 'disabled' | 'rate_limited'; retryAfterMs?: number }
