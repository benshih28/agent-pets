import type { PluginBadgeController } from '../plugin-badges.ts'
import type { PluginFeedController } from '../plugin-feed.ts'
import type { PluginEventSourceController } from '../plugin-event-source.ts'
import type { PluginContexts, PluginSkinFallbackInfo } from '../main/plugin-contexts.ts'
import { isPluginPanelNotificationId, isPluginPanelPluginId } from '../plugin-panel-validation.ts'
import type { IpcGroupHandlers } from './register.ts'
import { isSafeItemId } from '#shared/types/id-patterns.ts'
import { isPluginSkinPetId } from '#shared/utils/pet-id.ts'

export interface PluginFeedIpcDependencies {
  suite(): {
    feed: PluginFeedController
    badges: Pick<PluginBadgeController, 'list'>
    eventSource: Pick<PluginEventSourceController, 'list'>
  } | null
  contexts: Pick<PluginContexts, 'get' | 'isLinkHostAllowed' | 'takeSkinFallbacks'>
  fallbackCopy(info: PluginSkinFallbackInfo): { title: string; body: string }
  openExternal(url: string): Promise<void>
}

export function createPluginFeedIpc(deps: PluginFeedIpcDependencies): IpcGroupHandlers<'pluginFeed'> {
  return {
    getPluginFeedUnreadCount: () => {
      return deps.suite()?.feed.unreadCount() ?? 0
    },

    getPluginBadges: () => {
      return deps.suite()?.badges.list() ?? []
    },

    getPluginEventSourceStatuses: () => {
      return deps.suite()?.eventSource.list() ?? []
    },

    completePluginFeed: (_context, itemId) => {
      if (!isSafeItemId(itemId)) return false
      return deps.suite()?.feed.complete(itemId) ?? false
    },

    listPluginNotifications: () => {
      return { ok: true, value: deps.suite()?.feed.listNotifications() ?? [] }
    },

    markPluginNotificationRead: (_context, itemId) => {
      if (!isPluginPanelNotificationId(itemId)) return { ok: false, error: 'invalid_request' }
      return { ok: true, value: { read: deps.suite()?.feed.markRead(itemId) ?? false } }
    },

    markAllPluginNotificationsRead: (_context, pluginId) => {
      if (pluginId !== undefined && !isPluginPanelPluginId(pluginId)) return { ok: false, error: 'invalid_request' }
      return { ok: true, value: { marked: deps.suite()?.feed.markAllRead(pluginId) ?? 0 } }
    },

    clearPluginNotifications: (_context, pluginId) => {
      if (pluginId !== undefined && !isPluginPanelPluginId(pluginId)) return { ok: false, error: 'invalid_request' }
      return { ok: true, value: { removed: deps.suite()?.feed.clear(pluginId) ?? 0 } }
    },

    notifyPluginSkinFallback: (_context, petIds) => {
      if (!Array.isArray(petIds) || petIds.length > 250 || petIds.some(petId => !isPluginSkinPetId(petId))) return 0
      const feed = deps.suite()?.feed
      let added = 0
      for (const info of deps.contexts.takeSkinFallbacks(petIds as string[])) {
        const copy = deps.fallbackCopy(info)
        if (feed?.addSystemNotification(info.pluginId, info.pluginName, copy.title, copy.body)) added += 1
      }
      return added
    },

    openPluginFeedLink: async (_context, itemId) => {
      if (!isSafeItemId(itemId)) return false
      const item = deps.suite()?.feed.listNotifications().find(record => record.item.id === itemId)?.item
      if (!item?.link || !deps.contexts.get(item.pluginId)) return false
      let url: URL
      try { url = new URL(item.link) } catch { return false }
      if (url.protocol !== 'https:' || url.username || url.password || url.port
        || !deps.contexts.isLinkHostAllowed(item.pluginId, url.hostname.toLowerCase())) return false
      try {
        await deps.openExternal(url.href)
        return true
      } catch {
        return false
      }
    },
  }
}
