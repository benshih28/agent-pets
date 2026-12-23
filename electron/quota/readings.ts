import type { QuotaUsageResult } from '#shared/types/quota.ts'

export interface QuotaReadingsDeps {
  fetch(force: boolean): Promise<QuotaUsageResult>
  /** 真的寫進歷史才回 true。 */
  record(usage: QuotaUsageResult): boolean
  onRecorded(): void
  broadcast(usage: QuotaUsageResult): void
  /** 抓到新的一次才呼叫；回快取時不會。 */
  onFresh(): void
  logError(message: string, error: unknown): void
}

export interface QuotaReadings {
  read(force?: boolean): Promise<QuotaUsageResult>
}

/** 讀取額度的唯一入口：不論是畫面還是插件要的，都會記進歷史並更新畫面。 */
export function createQuotaReadings(deps: QuotaReadingsDeps): QuotaReadings {
  let lastUpdatedAt: string | null = null
  return {
    async read(force = false) {
      const usage = await deps.fetch(force)
      // 歷史可能剛被清除或剛開啟；內容沒變時它自己不會重寫。
      try {
        if (deps.record(usage)) deps.onRecorded()
      } catch (error) {
        deps.logError('History quota snapshot failed', error)
      }
      // 失敗退避期間會一直回同一份快取，不用重播。
      if (usage.updatedAt === lastUpdatedAt) return usage
      lastUpdatedAt = usage.updatedAt
      deps.broadcast(usage)
      deps.onFresh()
      return usage
    },
  }
}
