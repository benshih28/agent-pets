import type { QuotaProvider, QuotaUsageResult } from '#shared/types/quota.ts'

// Deliberately shorter than the renderer's poll interval: at equal values a scheduled poll lands on a
// nearly expired entry and gets a stale reading.
const CACHE_TTL_MS = 90_000
const FORCE_REFRESH_COOLDOWN_MS = 10_000
// A user who fixes a login and presses Refresh must not keep seeing the same error for the full TTL.
const ERROR_CACHE_TTL_MS = 10_000
// Auth/limit failures will not fix themselves in seconds; hammering the usage endpoint with the OAuth token can trigger stricter limits.
const AUTH_ERROR_CACHE_TTL_MS = 60_000
const MAX_ERROR_CACHE_TTL_MS = 15 * 60_000

/** TTL = min(上限, 基數 × 2^(連續失敗次數 − 1))；一次全部成功就歸零。 */
export function nextQuotaCacheTtl(fetched: QuotaProvider[], previousFailures: number): { ttlMs: number, failures: number } {
  const failed = fetched.filter((provider) => provider.error)
  if (failed.length === 0) return { ttlMs: CACHE_TTL_MS, failures: 0 }
  const failures = Math.min(previousFailures + 1, 16)
  const slow = failed.some((provider) => provider.errorKind !== undefined && provider.errorKind !== 'timeout')
  const base = slow ? AUTH_ERROR_CACHE_TTL_MS : ERROR_CACHE_TTL_MS
  return { ttlMs: Math.min(MAX_ERROR_CACHE_TTL_MS, base * 2 ** (failures - 1)), failures }
}

export interface QuotaProviderSource {
  /** 失敗也要回傳帶 `error` 的 provider，不可 reject；錯誤字串只能是固定文案，不含憑證或回應內容。 */
  fetch(now: () => number): Promise<QuotaProvider>
}

export interface QuotaServiceOptions {
  sources: readonly QuotaProviderSource[]
  now: () => number
}

export interface QuotaService {
  getUsage(force?: boolean): Promise<QuotaUsageResult>
  /** 不會觸發抓取；還沒抓過是 null。 */
  latest(): { result: QuotaUsageResult, at: number } | null
}

/** 時鐘倒退就當作已經過期，否則舊值會留到時鐘追上為止。 */
function isWithin(since: number, now: number, ms: number): boolean {
  return now >= since && now - since < ms
}

export function createQuotaService({ sources, now }: QuotaServiceOptions): QuotaService {
  // Only ever holds already-sanitized display data.
  const lastGoodProviders = new Map<QuotaProvider['id'], QuotaProvider>()
  let cached: { result: QuotaUsageResult, at: number, ttlMs: number } | null = null
  let inFlight: Promise<QuotaUsageResult> | null = null
  let lastFetchStartedAt = 0
  let consecutiveFailures = 0

  const withRetainedReadings = (providers: QuotaProvider[], nowIso: string): QuotaProvider[] => providers.map((provider) => {
    if (!provider.error) {
      const fresh: QuotaProvider = { ...provider, fetchedAt: nowIso }
      lastGoodProviders.set(provider.id, fresh)
      return fresh
    }
    const previous = lastGoodProviders.get(provider.id)
    if (!previous) return provider
    return {
      ...provider,
      plan: previous.plan,
      windows: previous.windows,
      fetchedAt: previous.fetchedAt,
      stale: true,
    }
  })

  const refresh = async (): Promise<QuotaUsageResult> => {
    const fetched = await Promise.all(sources.map((source) => source.fetch(now)))
    const updatedAt = new Date(now()).toISOString()
    const result = { updatedAt, providers: withRetainedReadings(fetched, updatedAt) }
    const { ttlMs, failures } = nextQuotaCacheTtl(fetched, consecutiveFailures)
    consecutiveFailures = failures
    cached = { result, at: now(), ttlMs }
    return result
  }

  return {
    latest: () => cached,
    async getUsage(force = false) {
      const startedAt = now()
      if (!force && cached && isWithin(cached.at, startedAt, cached.ttlMs)) return cached.result
      if (force && cached && isWithin(lastFetchStartedAt, startedAt, FORCE_REFRESH_COOLDOWN_MS)) {
        return {
          ...cached.result,
          throttled: { retryInSec: Math.max(1, Math.ceil((FORCE_REFRESH_COOLDOWN_MS - (startedAt - lastFetchStartedAt)) / 1000)) },
        }
      }
      if (inFlight) return inFlight
      lastFetchStartedAt = startedAt
      inFlight = refresh()
      try {
        return await inFlight
      } finally {
        inFlight = null
      }
    },
  }
}
