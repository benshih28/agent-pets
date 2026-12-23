// 插件讀取用量：驗證查詢、合併家族與公開型號、依用量版本快取列資料。
import { AGENT_FAMILY_KEYS, AGENT_FAMILY_REGISTRY, type AgentFamilyKey } from '#shared/types/agent.ts'
import { deepFreeze } from '#shared/types/freeze.ts'
import {
  PLUGIN_USAGE_MAX_DAYS,
  PLUGIN_USAGE_MAX_HOURS,
  type PluginUsageQuery,
  type PluginUsageResult,
} from '#shared/types/plugin-data.ts'
import { evictOldest } from '#shared/utils/bounded-map.ts'
import { calendarDayNumber, localDateKey } from '#shared/utils/local-date.ts'
import { hasOnlyKeys, isPlainRecord } from '#shared/utils/value-guards.ts'
import type { HistoryStore } from '../history.ts'
import { HOUR_MS, type UsageTotalsRow } from '../history/usage-reads.ts'
import { publicModel } from './public-model.ts'

const MAX_CACHED_QUERIES = 32
const QUERY_KEYS: ReadonlySet<string> = new Set(['grain', 'from', 'to'])
const FAMILY_BY_ADAPTER: ReadonlyMap<string, AgentFamilyKey> = new Map(
  AGENT_FAMILY_KEYS.map(family => [AGENT_FAMILY_REGISTRY[family].adapterId, family]),
)

export interface PluginUsageFailure {
  ok: false
  error: 'invalid_request' | 'host_unavailable'
}

export interface PluginUsageDeps {
  history(): HistoryStore | null
  now?: () => number
  localDate?: (timestamp: number) => string
  timeZone?: () => string
  logError?: (message: string, error?: unknown) => void
}

export interface PluginUsageReader {
  query(input: unknown): PluginUsageResult | PluginUsageFailure
}

function parseQuery(input: unknown): PluginUsageQuery | null {
  if (!isPlainRecord(input) || !hasOnlyKeys(input, QUERY_KEYS)) return null
  const { grain, from, to } = input
  if (grain === 'day') {
    if (typeof from !== 'string' || typeof to !== 'string') return null
    const first = calendarDayNumber(from)
    const last = calendarDayNumber(to)
    if (first === null || last === null || last < first || last - first >= PLUGIN_USAGE_MAX_DAYS) return null
    return { grain, from, to }
  }
  if (grain === 'hour') {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return null
    const span = (to as number) - (from as number)
    if (span <= 0 || span > PLUGIN_USAGE_MAX_HOURS * HOUR_MS) return null
    // 列以整點為單位，所以範圍向外對齊：頭尾那兩小時也回完整的數字，隨時間滑動的查詢在同一小時內是同一個快取鍵。
    return {
      grain,
      from: Math.floor((from as number) / HOUR_MS) * HOUR_MS,
      to: Math.ceil((to as number) / HOUR_MS) * HOUR_MS,
    }
  }
  return null
}

const compare = <T extends string | number>(a: T, b: T): number => a < b ? -1 : a > b ? 1 : 0

/** 多個原始型號可能映射到同一個公開型號，所以映射後才加總；列序是（時間、家族、型號）。 */
function publicRows<Bucket extends string | number>(
  stored: readonly UsageTotalsRow<Bucket>[],
  time: (bucket: Bucket) => { date: string } | { startAt: number },
): PluginUsageResult['rows'] {
  const merged = new Map<string, UsageTotalsRow<Bucket> & { agent: AgentFamilyKey }>()
  for (const row of stored) {
    if (row.input + row.output + row.cacheRead + row.cacheWrite === 0) continue
    const agent = FAMILY_BY_ADAPTER.get(row.adapterId)
    // 契約沒有「其他」家族：寧可整個查詢失敗，也不回少算的數字。
    if (!agent) throw new Error(`Usage adapter has no agent family: ${row.adapterId}`)
    const model = publicModel(row.model)
    const key = JSON.stringify([row.bucket, agent, model])
    const entry = merged.get(key)
    if (!entry) { merged.set(key, { ...row, agent, model }); continue }
    entry.input += row.input
    entry.output += row.output
    entry.cacheRead += row.cacheRead
    entry.cacheWrite += row.cacheWrite
  }
  return [...merged.values()]
    .sort((a, b) =>
      compare(a.bucket, b.bucket)
      || AGENT_FAMILY_KEYS.indexOf(a.agent) - AGENT_FAMILY_KEYS.indexOf(b.agent)
      || compare(a.model, b.model))
    .map(({ bucket, agent, model, input, output, cacheRead, cacheWrite }) =>
      ({ ...time(bucket), agent, model, input, output, cacheRead, cacheWrite }))
}

export function createPluginUsageReader(deps: PluginUsageDeps): PluginUsageReader {
  const now = deps.now ?? Date.now
  const localDate = deps.localDate ?? localDateKey
  const timeZone = deps.timeZone ?? (() => Intl.DateTimeFormat().resolvedOptions().timeZone)
  // 快取只放列：列只由查詢與已存資料決定；today、時區、hourSince 每次現算。
  const cache = new Map<string, PluginUsageResult['rows']>()
  let cachedStore: HistoryStore | null = null
  let cachedVersion = 0

  function rows(store: HistoryStore, query: PluginUsageQuery): PluginUsageResult['rows'] {
    if (store !== cachedStore || store.usageVersion !== cachedVersion) {
      cache.clear()
      cachedStore = store
      cachedVersion = store.usageVersion
    }
    const key = JSON.stringify([query.grain, query.from, query.to])
    const hit = cache.get(key)
    if (hit) {
      cache.delete(key)
      cache.set(key, hit)
      return hit
    }
    const fresh = deepFreeze(query.grain === 'day'
      ? publicRows(store.usageDayRows(query.from, query.to), date => ({ date }))
      : publicRows(store.usageHourRows(query.from, query.to), startAt => ({ startAt })))
    // 交易中讀到的可能是之後被復原的資料。
    if (!store.inTransaction) {
      cache.set(key, fresh)
      evictOldest(cache, MAX_CACHED_QUERIES)
    }
    return fresh
  }

  return {
    query(input) {
      const query = parseQuery(input)
      if (!query) return { ok: false, error: 'invalid_request' }
      const store = deps.history()
      if (!store) return { ok: false, error: 'host_unavailable' }
      try {
        return {
          today: localDate(now()),
          timeZone: timeZone(),
          hourSince: store.usageHourSince(),
          rows: rows(store, query),
        }
      } catch (error) {
        deps.logError?.('Plugin usage query failed', error)
        return { ok: false, error: 'host_unavailable' }
      }
    },
  }
}
