import { watch } from 'vue'
import { useAgentStore } from '#src/stores/agentStore.ts'

const SUCCESS_SWEEP_MS = 1_000
const IDLE_SWEEP_MS = 60_000

/** 安靜 session 清掃與額度輪詢；頁面隱藏時全部停下。 */
export function useRecurringWork(isPanelWindow: boolean) {
  const store = useAgentStore()
  let sweepTimer: ReturnType<typeof setInterval> | null = null
  let sweepPeriod = 0
  let quotaTimer: ReturnType<typeof setInterval> | null = null
  let quotaSettleTimer: ReturnType<typeof setTimeout> | null = null
  let lastSettleRefreshAt = 0

  function clearQuotaTimer(): void {
    if (quotaTimer) clearInterval(quotaTimer)
    quotaTimer = null
  }

  function clearSweepTimer(): void {
    if (sweepTimer) clearInterval(sweepTimer)
    sweepTimer = null
    sweepPeriod = 0
  }

  function stopTimers(): void {
    clearSweepTimer()
    clearQuotaTimer()
    if (quotaSettleTimer) clearTimeout(quotaSettleTimer)
    quotaSettleTimer = null
  }

  function syncTimers(): void {
    if (document.hidden) {
      stopTimers()
      return
    }
    // 成功狀態只停留幾秒，需要秒級清掃；其他期限都以分鐘計。
    const period = store.hasSuccessSessions ? SUCCESS_SWEEP_MS : IDLE_SWEEP_MS
    if (period !== sweepPeriod) {
      clearSweepTimer()
      sweepPeriod = period
      sweepTimer = setInterval(() => store.cleanupStale(), period)
    }
    if (!isPanelWindow && store.hasQuotaCapableSessions && !quotaTimer) {
      quotaTimer = setInterval(() => { void store.refreshQuota() }, store.quotaRefreshMs)
    }
  }

  function onVisibilityChange(): void {
    if (document.hidden) {
      stopTimers()
      return
    }
    store.cleanupStale()
    if (!isPanelWindow && store.hasQuotaCapableSessions) void store.refreshQuota()
    syncTimers()
  }

  watch(() => store.hasQuotaCapableSessions, (active) => {
    clearQuotaTimer()
    if (!active || isPanelWindow) return
    void store.refreshQuota()
    syncTimers()
  }, { immediate: true })

  // Forced to bypass the renderer throttle; main's force cooldown still collapses a burst into one request.
  watch(() => store.quotaStaleSignal, () => {
    if (isPanelWindow || document.hidden || quotaSettleTimer) return
    const sinceLast = Date.now() - lastSettleRefreshAt
    const delay = Math.max(
      store.quotaSettleDelayMs,
      store.quotaSettleMinIntervalMs - sinceLast,
    )
    quotaSettleTimer = setTimeout(() => {
      quotaSettleTimer = null
      if (!store.hasQuotaCapableSessions) return
      lastSettleRefreshAt = Date.now()
      void store.refreshQuota(true)
    }, delay)
  })

  watch(() => store.hasSuccessSessions, syncTimers, { immediate: true })

  function start(): void {
    document.addEventListener('visibilitychange', onVisibilityChange)
    syncTimers()
  }

  function stop(): void {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    stopTimers()
  }

  return { start, stop }
}
