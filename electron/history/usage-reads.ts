// 插件用量的讀取端：只做 SQL 聚合，不把每筆事件拉進 JS。
import { asInteger, type SqliteRow, type SqliteStore } from '../storage/sqlite.ts'

export const HOUR_MS = 3_600_000

export interface UsageTotalsRow<Bucket> {
  bucket: Bucket
  adapterId: string
  /** 寫入時的型號字串，空字串代表沒有紀錄。 */
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

const SUMS = `
  SUM(token_input) AS input, SUM(token_output) AS output,
  SUM(token_cache_read) AS cacheRead, SUM(token_cache_write) AS cacheWrite
`

function totals<Bucket>(row: SqliteRow, bucket: Bucket, model: unknown): UsageTotalsRow<Bucket> {
  return {
    bucket,
    adapterId: String(row.adapter_id),
    model: String(model),
    // 整欄都是 NULL 時 SUM 回 NULL。
    input: asInteger(row.input),
    output: asInteger(row.output),
    cacheRead: asInteger(row.cacheRead),
    cacheWrite: asInteger(row.cacheWrite),
  }
}

/** 本地日期含頭尾，合併所有專案。 */
export function readUsageDayRows(database: SqliteStore, from: string, to: string): UsageTotalsRow<string>[] {
  return database.prepare(`
    SELECT local_date, adapter_id, model, ${SUMS}
    FROM daily_model_stats
    WHERE local_date BETWEEN ? AND ?
    GROUP BY local_date, adapter_id, model
  `).all(from, to).map(row => totals(row, String(row.local_date), row.model))
}

/** 半開區間 [from, to)；bucket 是 UTC 整點的 epoch 毫秒。 */
export function readUsageHourRows(database: SqliteStore, from: number, to: number): UsageTotalsRow<number>[] {
  // occurred_at 可能帶小數（以秒記錄的來源），先轉整數才是向下取整。
  return database.prepare(`
    SELECT CAST(occurred_at AS INTEGER) / ${HOUR_MS} * ${HOUR_MS} AS start_at, adapter_id, token_model, ${SUMS}
    FROM events
    WHERE type = 'agent.token_usage' AND occurred_at >= ? AND occurred_at < ?
    GROUP BY start_at, adapter_id, token_model
  `).all(from, to).map(row => totals(row, asInteger(row.start_at), row.token_model))
}
