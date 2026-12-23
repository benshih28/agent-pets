import type { PluginQuotaResult, PluginQuotaWindow } from '#shared/types/plugin-data.ts'
import type { QuotaProvider, QuotaUsageResult, QuotaWindow } from '#shared/types/quota.ts'

/** 插件造成的抓取間隔下限；抓取要用登入憑證，所以比畫面自己的輪詢更慢。 */
export const PLUGIN_QUOTA_MAX_AGE_MS = 5 * 60_000

const WINDOW_IDS: ReadonlyMap<string, string> = new Map([['Session', 'session'], ['Weekly', 'weekly']])

function publicWindows(windows: readonly QuotaWindow[]): PluginQuotaWindow[] {
  const used = new Set<string>()
  let others = 0
  return windows.map(({ label, usedPercent, remainingPercent, resetsAt, windowMinutes, overage }) => {
    const known = WINDOW_IDS.get(label)
    const id = known && !used.has(known) ? known : `other-${others += 1}`
    used.add(id)
    return { id, usedPercent, remainingPercent, ...(resetsAt ? { resetsAt } : {}), ...(windowMinutes ? { windowMinutes } : {}), ...(overage ? { overage } : {}) }
  })
}

/** 逐欄挑出可以公開的部分；方案名與錯誤原文不在其中，之後新增的欄位也不會自動流出。 */
function publicProvider({ id, windows, fetchedAt, stale, errorKind, error }: QuotaProvider): PluginQuotaResult['providers'][number] {
  return {
    agent: id,
    windows: publicWindows(windows),
    ...(fetchedAt ? { fetchedAt } : {}),
    ...(stale ? { stale } : {}),
    ...(error ? { errorKind: errorKind ?? 'unavailable' } : {}),
  }
}

export interface PluginQuotaDeps {
  /** 最近一次抓取的結果；還沒抓過是 null。 */
  latest(): { result: QuotaUsageResult, at: number } | null
  read(): Promise<QuotaUsageResult>
  now(): number
}

/** 結果夠新就直接回，否則向共用服務要一次；不論有多少插件、呼叫多少次，造成的抓取 ≤ 經過時間 ÷ 間隔 + 1。 */
export async function readPluginQuota(deps: PluginQuotaDeps): Promise<PluginQuotaResult> {
  const latest = deps.latest()
  const age = latest ? deps.now() - latest.at : Infinity
  const { updatedAt, providers } = latest && age >= 0 && age < PLUGIN_QUOTA_MAX_AGE_MS ? latest.result : await deps.read()
  return { updatedAt, providers: providers.map(publicProvider) }
}
