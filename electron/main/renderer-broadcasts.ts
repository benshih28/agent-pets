import type { PluginEventSourceStatusView } from '#shared/types/plugin.ts'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import type { PermissionRequestView } from '#shared/types/permission.ts'
import type { PresentationIntent } from '#shared/types/presentation.ts'
import type { LocalServerHealthSnapshot } from '#shared/types/reliability.ts'
import { IPC } from '#shared/ipc/contract.ts'
import { createLatestValueCoalescer } from '../ipc/broadcast-coalescer.ts'
import { broadcast, emit } from '../ipc/emit.ts'
import type { PluginSuiteDeps } from './plugin-suite.ts'
import type { WindowPair } from './window-pair.ts'

/** 主行程 → 兩個視窗的推播；哪個通道送到哪個視窗都在這裡。 */
export function createRendererBroadcasts(windows: WindowPair) {
  const queueUnreadCount = createLatestValueCoalescer((count: number) => {
    broadcast(windows.all(), IPC.pluginFeed.onPluginFeedUnreadCount, count)
    broadcast(windows.all(), IPC.pluginFeed.onPluginNotificationsChanged)
  })
  const queueEventSources = createLatestValueCoalescer((statuses: PluginEventSourceStatusView[]) => {
    emit(windows.panel(), IPC.pluginFeed.onPluginEventSourceChanged, statuses)
  })
  const plugins: PluginSuiteDeps['send'] = {
    badges: badges => emit(windows.pet(), IPC.pluginFeed.onPluginBadgesChanged, badges),
    feedItem: item => emit(windows.pet(), IPC.pluginFeed.onPluginFeedItem, item),
    unreadCount: queueUnreadCount,
    eventSources: queueEventSources,
    panelTheme: state => emit(windows.panel(), IPC.panelTheme.onPanelThemeChanged, state),
    petTheme: state => emit(windows.pet(), IPC.panelTheme.onPetStatusThemeChanged, state),
    panelViewClosed: event => emit(windows.panel(), IPC.pluginPanelView.onPluginPanelViewClosed, event),
  }

  return {
    plugins,
    skinsChanged: (removedPetIds: readonly string[]) => broadcast(windows.all(), IPC.pluginFeed.onPluginSkinsChanged, [...new Set(removedPetIds)]),
    preferences: (preferences: DesktopPreferences) => broadcast(windows.all(), IPC.desktop.onDesktopPreferencesUpdated, preferences),
    powerSave: (enabled: boolean) => broadcast(windows.all(), IPC.desktop.onPowerSaveStateUpdated, enabled),
    permissionRequests: (requests: PermissionRequestView[]) => broadcast(windows.all(), IPC.permission.onPermissionRequestsUpdated, requests),
    presentationIntent: (intent: PresentationIntent) => broadcast(windows.all(), IPC.agentEvents.onPresentationIntent, intent),
    serverHealth: (snapshot: LocalServerHealthSnapshot) => broadcast(windows.all(), IPC.reliability.onServerHealthChanged, snapshot),
  }
}
