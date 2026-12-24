import { onMounted, onUnmounted, ref, watch } from 'vue'
import type { HistoryRangeDays, HistorySummary } from '#shared/types/history.ts'
import { localDateKey } from '#shared/utils/local-date.ts'
import { backend } from '#src/backend.ts'
import { useHistoryRefresh } from '#src/composables/useHistoryRefresh.ts'
import { createCoalescedRefresh } from '#src/utils/async-refresh.ts'
import { t } from '#src/i18n.ts'
import { useAgentStore } from '#src/stores/agentStore.ts'
import { readStored, writeStored } from '#src/utils/local-storage.ts'
import { STORAGE_KEYS } from '#src/utils/storage-keys.ts'

/** 歷史摘要的讀取、匯出、清除與自動更新（歷史事件、跨日）。 */
export function useHistorySummary(active: () => boolean) {
  const store = useAgentStore()
  let actionTimer: ReturnType<typeof setTimeout> | null = null
  let dayWatchTimer: ReturnType<typeof setInterval> | null = null
  const historySummary = ref<HistorySummary | null>(null)
  const historyLoading = ref(false)
  const historyError = ref('')
  const historyAction = ref('')
  const historyProjectFilter = ref('')
  const historyExporting = ref(false)
  const lastExportPath = ref('')
  const historyRange = ref<HistoryRangeDays>(readStored(STORAGE_KEYS.historyRange))

  function selectRange(days: HistoryRangeDays): void {
    if (historyRange.value === days) return
    historyRange.value = days
    writeStored(STORAGE_KEYS.historyRange, days)
    void refreshHistory()
  }

  const queryKey = (): string => `${historyRange.value}:${historyProjectFilter.value}`
  let shownKey = ''

  // 畫面上的摘要＝目前 (range, project) 的查詢結果：參數在執行時才讀，載入中改了條件就由排隊的那次寫入。
  const refreshHistory = createCoalescedRefresh(async () => {
    historyLoading.value = true
    historyError.value = ''
    const key = queryKey()
    let summary: HistorySummary | null | undefined
    try {
      summary = await backend()?.getHistorySummary(historyProjectFilter.value || undefined, historyRange.value)
    } catch {
      summary = undefined
    }
    historyLoading.value = false
    if (key !== queryKey()) return
    if (summary) {
      historySummary.value = summary
      shownKey = key
    } else if (!historySummary.value || shownKey !== key) {
      // 同一條件的重新整理失敗時保留原本的數字；換了條件就不能沿用舊數字。
      historySummary.value = null
      historyError.value = t('historyDataUnavailable')
    }
  })

  function onProjectChange(value: string): void {
    historyProjectFilter.value = value
    void refreshHistory()
  }

  function announce(message: string, path = ''): void {
    historyAction.value = message
    lastExportPath.value = path
    if (actionTimer) clearTimeout(actionTimer)
    actionTimer = setTimeout(() => { historyAction.value = ''; lastExportPath.value = '' }, 8_000)
  }

  function dismissAction(): void {
    historyAction.value = ''
    lastExportPath.value = ''
    if (actionTimer) clearTimeout(actionTimer)
  }

  async function exportHistory(format: 'json' | 'csv'): Promise<void> {
    dismissAction()
    historyExporting.value = true
    try {
      const result = await backend()?.exportHistory({
        format,
        rangeDays: historyRange.value,
        ...(historyProjectFilter.value ? { projectId: historyProjectFilter.value } : {}),
      })
      if (result?.ok) announce(t('growth.exportedTo', { path: result.path ?? '' }), result.path ?? '')
      else if (result?.error === 'cancelled') announce(t('historyExportCancelled'))
      else if (result?.error === 'write_failed') announce(t('growth.exportWriteFailed'))
      else if (result?.error === 'unavailable') announce(t('growth.exportUnavailable'))
      else announce(t('historyActionFailed'))
    } catch {
      announce(t('historyActionFailed'))
    } finally {
      historyExporting.value = false
    }
  }

  async function revealExport(): Promise<void> {
    try { await backend()?.revealHistoryExport() } catch { /* nothing to reveal */ }
  }

  const confirmClear = ref(false)

  async function performClearHistory(): Promise<void> {
    confirmClear.value = false
    dismissAction()
    try {
      const result = await backend()?.clearHistory()
      if (result?.ok) {
        announce(t('historyCleared'))
        await refreshHistory()
      } else announce(t('historyActionFailed'))
    } catch {
      announce(t('historyActionFailed'))
    }
  }

  // 不在這個分頁時不接收更新，所以每次回來都重讀；載入中仍顯示原本的數字。
  watch(active, active => { if (active) void refreshHistory() }, { immediate: true })
  watch(() => store.projectPets, projects => {
    if (historyProjectFilter.value && !projects.some(project => project.projectId === historyProjectFilter.value)) {
      historyProjectFilter.value = ''
      if (active()) void refreshHistory()
    }
  })

  // A panel left open past midnight must not keep showing yesterday as "today".
  function refreshWhenDayChanges(): void {
    const summary = historySummary.value
    if (active() && summary && summary.localDate !== localDateKey(Date.now())) void refreshHistory()
  }

  useHistoryRefresh(() => { void refreshHistory() }, 500, active)

  onMounted(() => {
    dayWatchTimer = setInterval(refreshWhenDayChanges, 60_000)
  })
  onUnmounted(() => {
    if (actionTimer) clearTimeout(actionTimer)
    if (dayWatchTimer) clearInterval(dayWatchTimer)
  })

  return {
    historySummary, historyLoading, historyError, historyAction, historyProjectFilter, historyExporting, lastExportPath,
    historyRange, selectRange, onProjectChange, refreshHistory, dismissAction, exportHistory, revealExport,
    confirmClear, performClearHistory,
  }
}
