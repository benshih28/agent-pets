import type { AchievementUnlock } from '#shared/types/achievement.ts'
import type { AgentStatusEvent } from '#shared/types/agent.ts'
import { EMPTY_ATTENTION, type AttentionRequestLike } from '../attention-tracker.ts'
import type { DesktopNotificationService, DesktopNotificationServiceOptions } from '../desktop-notifications.ts'
import type { DesktopTrayController } from '../desktop-tray.ts'

export interface DesktopShellDeps {
  createNotifications(onAttentionChanged: DesktopNotificationServiceOptions['onAttentionChanged']): DesktopNotificationService
  createTray(): DesktopTrayController
}

/** 系統匣圖示與系統通知；兩者共用「有幾件事在等使用者」這個數字。 */
export interface DesktopShell {
  startNotifications(): void
  startTray(): void
  rebuildTray(): void
  handleEvent(event: AgentStatusEvent): void
  showAchievement(unlock: AchievementUnlock): void
  setPermissionRequests(requests: readonly AttentionRequestLike[]): void
  /** 先取出勿擾期間錯過的數量；回傳的動作在勿擾關閉之後才顯示摘要。 */
  takeDndSummary(): () => void
  close(): void
}

export function createDesktopShell(deps: DesktopShellDeps): DesktopShell {
  let notifications: DesktopNotificationService | null = null
  let tray: DesktopTrayController | null = null

  function syncAttention(): void {
    tray?.setAttention(notifications?.getAttention() ?? EMPTY_ATTENTION)
  }

  return {
    startNotifications: () => { notifications ??= deps.createNotifications(syncAttention) },
    startTray: () => {
      if (tray) return
      tray = deps.createTray()
      try {
        tray.create()
      } catch (error) {
        // Linux desktops without a StatusNotifier/AppIndicator host must not take the app down.
        console.error('Tray is unavailable', error instanceof Error ? error.message : error)
      }
    },
    rebuildTray: () => tray?.rebuild(),
    handleEvent: event => notifications?.handleEvent(event),
    showAchievement: unlock => notifications?.showAchievement(unlock),
    setPermissionRequests: requests => {
      if (notifications) notifications.setPermissionRequests(requests)
      else syncAttention()
    },
    takeDndSummary: () => {
      const missed = notifications?.takeDndMissedCount() ?? 0
      return () => { if (missed > 0) notifications?.showDndSummary(missed) }
    },
    close: () => {
      notifications?.destroy()
      notifications = null
      tray?.destroy()
      tray = null
    },
  }
}
