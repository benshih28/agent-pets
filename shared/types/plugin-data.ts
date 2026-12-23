// 宿主提供給插件讀取的資料。這裡的欄位就是公開契約：不含對話內容、絕對路徑、帳號、方案名或 session id。
import type { AgentFamilyKey, QuotaFamilyKey } from './agent.ts'
import type { QuotaErrorKind } from './quota.ts'

/** 會通知「有變」的資料；名稱同時是權限鍵。 */
export const PLUGIN_DATA_TOPICS = ['usage', 'quota', 'turns'] as const
export type PluginDataTopic = typeof PLUGIN_DATA_TOPICS[number]

export function isPluginDataTopic(value: unknown): value is PluginDataTopic {
  return PLUGIN_DATA_TOPICS.includes(value as PluginDataTopic)
}

/** 插件能讀的宿主資料；名稱同時是權限鍵。`skills` 沒有變更通知。 */
export const PLUGIN_DATA_READS = [...PLUGIN_DATA_TOPICS, 'skills'] as const
export type PluginDataRead = typeof PLUGIN_DATA_READS[number]

export const PLUGIN_USAGE_MAX_DAYS = 366
/** 每小時資料逐筆加總，範圍越大主程序停得越久；更長的範圍請分次查。 */
export const PLUGIN_USAGE_MAX_HOURS = 48
export const PLUGIN_TURN_LIMIT = 100

export type PluginUsageQuery =
  /** 本地日期 YYYY-MM-DD，含頭尾。 */
  | { grain: 'day', from: string, to: string }
  /** epoch 毫秒；回傳和半開區間 [from, to) 有重疊的每個整點小時，各為整小時的合計。 */
  | { grain: 'hour', from: number, to: number }

export interface PluginUsageTokens {
  agent: AgentFamilyKey
  /** 公開型號；認不得的一律是 `other`，沒有紀錄的是 `unknown`。 */
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface PluginUsageResult {
  today: string
  /** 目前的時區；較早的日期列可能是在別的時區記下的。 */
  timeZone: string
  /** 每小時資料從這個時間起才完整；更早的只剩每日加總。 */
  hourSince: number
  rows: Array<PluginUsageTokens & ({ date: string } | { startAt: number })>
}

export interface PluginQuotaWindow {
  /** `session`、`weekly`，或依序編號的 `other-1`、`other-2`…；服務給的名稱可能含內部代號，不提供。 */
  id: string
  usedPercent: number
  remainingPercent: number
  resetsAt?: string
  /** 額度視窗的長度；來源沒有說明時省略。 */
  windowMinutes?: number
  overage?: boolean
}

export interface PluginQuotaResult {
  updatedAt: string
  providers: Array<{
    agent: QuotaFamilyKey
    windows: PluginQuotaWindow[]
    fetchedAt?: string
    stale?: boolean
    errorKind?: QuotaErrorKind
  }>
}

export type PluginTurnOutcome = 'success' | 'error' | 'interrupted'

export interface PluginTurn {
  seq: number
  agent: AgentFamilyKey | 'other'
  outcome: PluginTurnOutcome
  /** 沒看到開始時為 null。 */
  startedAt: number | null
  endedAt: number
}

export interface PluginTurnCursor { epoch: string, after: number }

export interface PluginTurnResult {
  /** 每次啟動都不同；不同就代表中間可能漏了。 */
  epoch: string
  /** 保留的最舊一筆；沒有資料時是 latestSeq + 1。`after < oldestSeq - 1` 代表漏了。 */
  oldestSeq: number
  latestSeq: number
  rows: PluginTurn[]
}

export type PluginSkillAgent = AgentFamilyKey | 'gemini'

export interface PluginSkillPlace {
  /** 顯示用標籤，例如 `~/.agents/skills` 或 `$CODEX_HOME/skills`；不是可用的路徑。 */
  directory: string
  /** 技能資料夾在 directory 之下的位置，一律用 `/`；空字串是 directory 本身。 */
  path: string
}

export interface PluginSkill {
  /** 當標題用；可能重複，不是識別碼。 */
  name: string
  description: string | null
  /** 至少一筆；連結和它的目標是同一個技能。 */
  locations: Array<PluginSkillPlace & {
    /** 依位置與格式會列出這個技能的工具，以及它在該工具裡的名稱；不代表工具已安裝或技能已啟用。 */
    agents: Array<{ agent: PluginSkillAgent, name: string }>
  }>
}

export interface PluginSkillResult {
  skills: PluginSkill[]
  /** 存在但讀不到或看不懂的技能；path 是空字串時代表整個目錄。 */
  unread: PluginSkillPlace[]
  /** 碰到掃描上限，清單不完整。 */
  truncated: boolean
}
