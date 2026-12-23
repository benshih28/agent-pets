import { onUnmounted, ref, shallowRef, watch } from 'vue'
import {
  HISTORY_SESSION_PAGE_DEFAULT,
  HISTORY_SESSION_SEARCH_MAX,
  type HistorySessionCursor,
  type HistorySessionListItem,
  type HistorySessionOutcome,
  type HistorySessionQuery,
} from '#shared/types/history.ts'
import { backend } from '#src/backend.ts'
import { useHistoryRefresh } from '#src/composables/useHistoryRefresh.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const SEARCH_DEBOUNCE_MS = 250
const REFRESH_DEBOUNCE_MS = 800

export interface HistorySessionScope {
  readonly active: boolean
  readonly rangeDays: number
  readonly projectId: string
}

/** 歷史工作階段清單：篩選條件、分頁、過期回應丟棄與更新訂閱。 */
export function useHistorySessions(props: HistorySessionScope) {
  const adapterFilter = ref('')
  const outcomeFilter = ref('')
  const search = ref('')
  const appliedSearch = ref('')
  const customRange = ref(false)
  const fromDate = ref('')
  const toDate = ref('')
  let searchTimer: ReturnType<typeof setTimeout> | null = null

  /** Day arithmetic goes through Date so a DST day (23 or 25 hours) still ends at the next local midnight. */
  function localDayStart(value: string, dayOffset = 0): number {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
    if (!match) return Number.NaN
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + dayOffset).getTime()
  }

  function currentQuery(): HistorySessionQuery {
    const query: HistorySessionQuery = {}
    if (props.projectId) query.projectId = props.projectId
    if (adapterFilter.value) query.adapterId = adapterFilter.value
    if (outcomeFilter.value) query.outcome = outcomeFilter.value as HistorySessionOutcome
    if (appliedSearch.value) query.search = appliedSearch.value
    if (customRange.value) {
      const from = localDayStart(fromDate.value)
      const to = localDayStart(toDate.value, 1)
      if (Number.isFinite(from)) query.from = from
      if (Number.isFinite(to)) query.to = to - 1
    } else {
      query.from = Date.now() - props.rangeDays * DAY_MS
    }
    return query
  }

  const items = shallowRef<HistorySessionListItem[]>([])
  const nextCursor = ref<HistorySessionCursor | null>(null)
  const loading = ref(false)
  const loadingMore = ref(false)
  const error = ref(false)
  const loaded = ref(false)
  const loadMoreFailed = ref(false)
  let requestSeq = 0
  // Reused for every later page: recomputing it would move the rolling "last N days" bound.
  let pageQuery: HistorySessionQuery = {}

  async function reload(): Promise<void> {
    const seq = ++requestSeq
    loading.value = true
    error.value = false
    loadMoreFailed.value = false
    pageQuery = currentQuery()
    try {
      const page = await backend()?.listHistorySessions(pageQuery)
      if (seq !== requestSeq) return
      items.value = page?.items ?? []
      nextCursor.value = page?.nextCursor ?? null
      loaded.value = true
    } catch {
      if (seq === requestSeq) error.value = true
    } finally {
      if (seq === requestSeq) loading.value = false
    }
  }

  async function loadMore(): Promise<void> {
    const cursor = nextCursor.value
    if (!cursor || loadingMore.value) return
    const seq = requestSeq
    loadingMore.value = true
    loadMoreFailed.value = false
    try {
      const page = await backend()?.listHistorySessions({ ...pageQuery, cursor })
      // A filter change while this page was in flight makes it stale.
      if (seq !== requestSeq || !page) return
      const known = new Set(items.value.map(item => item.id))
      items.value = [...items.value, ...page.items.filter(item => !known.has(item.id))]
      nextCursor.value = page.nextCursor
    } catch {
      if (seq === requestSeq) loadMoreFailed.value = true
    } finally {
      loadingMore.value = false
    }
  }

  function onSearchInput(value: string): void {
    search.value = value
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = setTimeout(() => {
      searchTimer = null
      const trimmed = value.trim().slice(0, HISTORY_SESSION_SEARCH_MAX)
      if (trimmed !== appliedSearch.value) appliedSearch.value = trimmed
    }, SEARCH_DEBOUNCE_MS)
  }

  watch(
    () => [props.active, props.rangeDays, props.projectId, adapterFilter.value, outcomeFilter.value, appliedSearch.value, customRange.value, fromDate.value, toDate.value],
    () => { if (props.active) void reload() },
    { immediate: true },
  )

  const selected = shallowRef<HistorySessionListItem | null>(null)
  let missedRefresh = false

  function closeDetail(): void {
    selected.value = null
    if (!missedRefresh) return
    missedRefresh = false
    if (props.active && items.value.length <= HISTORY_SESSION_PAGE_DEFAULT) void reload()
  }

  useHistoryRefresh(() => { void reload() }, REFRESH_DEBOUNCE_MS, () => {
    // Only the first page refreshes on its own, so a reader who loaded more keeps their place.
    if (!props.active || items.value.length > HISTORY_SESSION_PAGE_DEFAULT) return false
    if (selected.value) { missedRefresh = true; return false }
    return true
  })
  onUnmounted(() => {
    if (searchTimer) clearTimeout(searchTimer)
    requestSeq += 1
  })

  return {
    adapterFilter, outcomeFilter, search, customRange, fromDate, toDate, onSearchInput,
    items, nextCursor, loading, loadingMore, error, loaded, loadMoreFailed, reload, loadMore,
    selected, closeDetail,
  }
}
