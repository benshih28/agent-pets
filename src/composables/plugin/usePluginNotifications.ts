import { computed, onMounted, onUnmounted, ref } from 'vue'
import { backend } from '#src/backend.ts'
import { locale, t, tPlural } from '#src/i18n.ts'
import type { PluginNotificationRecord, PluginPanelPlugin } from '#shared/types/plugin.ts'
import { formatDateTime } from '#src/utils/intl-format.ts'
import { type PluginPanelFeedback, type RunPluginAction } from '#src/composables/plugin/panel-deps.ts'
import { createCoalescedRefresh } from '#src/utils/async-refresh.ts'

export interface PluginNotificationsDeps {
  pluginById(pluginId: string): PluginPanelPlugin | null
  feedback: Pick<PluginPanelFeedback, 'notify' | 'setError'>
  dismissToast(id: number): void
  runPluginAction: RunPluginAction
}

// 延遲提交：復原視窗內只隱藏；離開頁面或再次清除時先提交前一批。
const CLEAR_UNDO_MS = 5000

export function usePluginNotifications(deps: PluginNotificationsDeps) {
  const { pluginById, dismissToast, runPluginAction } = deps
  const { notify, setError } = deps.feedback

  const notifications = ref<PluginNotificationRecord[]>([])
  const hiddenNotificationIds = ref(new Set<string>())
  const visibleNotifications = computed(() => notifications.value.filter(record => !hiddenNotificationIds.value.has(record.item.id)))
  let pendingClear: { ids: Set<string>; pluginId?: string; timer: ReturnType<typeof setTimeout>; toastId?: number } | null = null
  let removeNotificationsListener: (() => void) | null = null

  const refreshNotifications = createCoalescedRefresh(async () => {
    try {
      const result = await backend()?.listPluginNotifications()
      if (result?.ok) notifications.value = result.value
      else if (result && !result.ok) setError(result.error)
    } catch {
      setError('plugin_action_failed')
    }
  })

  async function markNotificationRead(itemId: string): Promise<void> {
    await runPluginAction(null, () => backend()?.markPluginNotificationRead(itemId), refreshNotifications)
  }

  async function openNotificationLink(itemId: string): Promise<void> {
    try {
      const opened = await backend()?.openPluginFeedLink(itemId)
      if (!opened) setError('plugin_action_failed')
    } catch {
      setError('plugin_action_failed')
    }
  }

  async function commitPendingClear(): Promise<void> {
    const pending = pendingClear
    if (!pending) return
    pendingClear = null
    clearTimeout(pending.timer)
    if (pending.toastId !== undefined) dismissToast(pending.toastId)
    try {
      const result = await backend()?.clearPluginNotifications(pending.pluginId)
      if (result && !result.ok) setError(result.error)
    } catch {
      setError('plugin_action_failed')
    } finally {
      // 提交期間可能又有新的清除，只解除這一批的隱藏。
      hiddenNotificationIds.value = new Set([...hiddenNotificationIds.value].filter(id => !pending.ids.has(id)))
      await refreshNotifications()
    }
  }

  async function clearNotifications(pluginId?: string): Promise<void> {
    await commitPendingClear()
    const ids = new Set(notifications.value.filter(record => !pluginId || record.item.pluginId === pluginId).map(record => record.item.id))
    if (ids.size === 0) return
    hiddenNotificationIds.value = ids
    const own: NonNullable<typeof pendingClear> = { ids, pluginId, timer: setTimeout(() => void commitPendingClear(), CLEAR_UNDO_MS) }
    pendingClear = own
    own.toastId = notify({
      tone: 'success',
      text: tPlural('plugins.notificationsCleared', ids.size),
      durationMs: CLEAR_UNDO_MS,
      action: {
        label: t('plugins.undo'),
        run: () => {
          if (pendingClear !== own) return
          clearTimeout(own.timer)
          pendingClear = null
          hiddenNotificationIds.value = new Set()
        },
      },
    })
  }

  async function markAllNotificationsRead(pluginId?: string): Promise<void> {
    const hasUnread = visibleNotifications.value.some(record => !record.read && (!pluginId || record.item.pluginId === pluginId))
    if (!hasUnread) return
    await runPluginAction(null, () => backend()?.markAllPluginNotificationsRead(pluginId), refreshNotifications)
  }

  function notificationSource(item: PluginNotificationRecord): string {
    return pluginById(item.item.pluginId)?.manifest?.name[locale.value] ?? item.item.pluginName[locale.value]
  }

  function notificationTime(timestamp: number): string {
    return formatDateTime(timestamp, locale.value)
  }

  onMounted(() => {
    removeNotificationsListener = backend()?.onPluginNotificationsChanged(() => {
      void refreshNotifications()
    }) ?? null
  })

  onUnmounted(() => {
    void commitPendingClear()
    removeNotificationsListener?.()
    removeNotificationsListener = null
  })

  return {
    notifications,
    visibleNotifications,
    refreshNotifications,
    markNotificationRead,
    openNotificationLink,
    clearNotifications,
    markAllNotificationsRead,
    notificationSource,
    notificationTime,
  }
}
