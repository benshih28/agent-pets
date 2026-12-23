import type { PluginManifest } from '#shared/types/plugin.ts'
import type { PluginErrorCode } from '#shared/types/plugin-errors.ts'
import type { PresentationReaction } from '#shared/types/presentation.ts'
import type { AppLocale } from '#shared/types/locale.ts'
import type { PluginDataRead } from '#shared/types/plugin-data.ts'
import type { PluginThemeSnapshot } from '#shared/types/plugin-theme.ts'
import type { PluginFeedController } from '../plugin-feed.ts'
import type { PluginNetLimits, PluginNetworkClient } from '../plugin-net.ts'

export interface PluginBrokerContext {
  manifest: PluginManifest
  enabled: boolean
  pluginsEnabled: boolean
  dndEnabled: boolean
  storageBytesPerPlugin: number
  grantedHosts?: string[]
  netLimits?: PluginNetLimits
}

export interface PluginReactionRequest {
  reaction: PresentationReaction
  petId?: string
  ttlMs: number
}

export interface PluginBrokerLogEntry {
  at: number
  level: 'info' | 'warn' | 'error'
  message: string
}

export interface PluginBrokerDiagnostic {
  at: number
  code: PluginErrorCode
  method?: string
}

export interface PluginBrokerOptions {
  userDataDirectory: string
  getContext: (pluginId: string) => PluginBrokerContext | null
  feed: PluginFeedController
  onReaction: (pluginId: string, request: PluginReactionRequest) => { ok: boolean; error?: PluginErrorCode }
  now?: () => number
  onLog?: (pluginId: string, entry: PluginBrokerLogEntry) => void
  network?: PluginNetworkClient
  onRequestHost?: (pluginId: string, host: unknown, reason: unknown) => Promise<unknown> | unknown
  onSecretGet?: (pluginId: string, key: string) => string | { ok: false; error: PluginErrorCode }
  onSettingsGet?: (pluginId: string) => Record<string, unknown> | { ok: false; error: PluginErrorCode }
  onAgentStatusGet?: (pluginId: string) => unknown | { ok: false; error: PluginErrorCode }
  onAgentEmit?: (pluginId: string, event: unknown) => unknown | { ok: false; error: PluginErrorCode }
  onBadgeSet?: (pluginId: string, badge: unknown) => unknown | { ok: false; error: PluginErrorCode }
  onThemeGet?: () => PluginThemeSnapshot | null
  onLocaleGet?: () => AppLocale
  /** 權限、參數個數與次數上限已檢查；`query` 是插件給的，尚未驗證。 */
  onDataRead?: (topic: PluginDataRead, query: unknown) => Promise<unknown> | unknown
  onPortsList?: (pluginId: string) => Promise<unknown> | unknown
}

export type RpcResponse = { id: string; ok: true; value: unknown } | { id: string; ok: false; error: PluginErrorCode }
