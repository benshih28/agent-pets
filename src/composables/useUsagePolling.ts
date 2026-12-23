import { onBeforeUnmount, ref, watch } from 'vue'
import type { HistoryUsageBlock } from '#shared/types/history.ts'
import { backend } from '#src/backend.ts'
import { useHistoryRefresh } from '#src/composables/useHistoryRefresh.ts'
import { useAgentStore } from '#src/stores/agentStore.ts'

/** 用量分頁可見時輪詢額度、讀取用量區塊，並在歷史更新時重讀區塊。 */
export function useUsagePolling(active: () => boolean) {
  const store = useAgentStore()
  let pollTimer: ReturnType<typeof setInterval> | null = null
  const usageBlocks = ref<HistoryUsageBlock[]>([])

  let blocksInFlight = false

  // Read-only IPC (no log scan), so the historyUpdated broadcast cannot loop back into a scan.
  async function refreshBlocks(): Promise<void> {
    if (blocksInFlight) return
    blocksInFlight = true
    try {
      const blocks = await backend()?.getUsageBlocks()
      if (Array.isArray(blocks)) usageBlocks.value = blocks
    } catch { /* blocks are supplementary; keep the last reading */ } finally {
      blocksInFlight = false
    }
  }

  function syncPolling(): void {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = null
    if (!active()) return
    void store.refreshQuota()
    void refreshBlocks()
    pollTimer = setInterval(() => {
      if (!document.hidden) void store.refreshQuota()
    }, store.quotaRefreshMs)
  }

  watch(active, syncPolling, { immediate: true })
  useHistoryRefresh(() => { void refreshBlocks() }, 1_000, active)
  onBeforeUnmount(() => {
    if (pollTimer) clearInterval(pollTimer)
  })

  return { usageBlocks }
}
