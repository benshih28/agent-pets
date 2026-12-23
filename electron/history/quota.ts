import { DAY_MS } from '#shared/utils/time.ts'
import type { HistoryQuotaProvider, HistoryQuotaSnapshot, HistoryQuotaWindow } from '#shared/types/history.ts'
import { asRecord } from '#shared/utils/value-guards.ts'
import type { SqliteStore } from '../storage/sqlite.ts'
import { digest, safeText } from './values.ts'

const MAX_QUOTA_SNAPSHOTS = 500
const QUOTA_SNAPSHOT_RETENTION_MS = 30 * DAY_MS
const MAX_QUOTA_PROVIDERS = 8
const MAX_QUOTA_WINDOWS = 32

/** 以寫入順序為準：系統時鐘往回調之後，時間最大的那筆可能是舊的。 */
export function latestQuotaSnapshot(database: SqliteStore): HistoryQuotaSnapshot | null {
  return parseQuotaSnapshot(database.prepare(
    'SELECT payload_json FROM quota_snapshots ORDER BY rowid DESC LIMIT 1',
  ).get()?.payload_json)
}

export function recordQuotaSnapshot(database: SqliteStore, value: unknown, now: () => number): boolean {
  const snapshot = normalizeQuotaSnapshot(value)
  if (!snapshot) return false
  // Identity is the readings alone: polling must not write or broadcast when the quota is unchanged.
  const providersJson = JSON.stringify(snapshot.providers)
  const latest = latestQuotaSnapshot(database)
  if (latest && JSON.stringify(latest.providers) === providersJson) return false
  const snapshotId = digest(`${snapshot.updatedAt}:${providersJson}`)
  database.prepare(`
    INSERT OR REPLACE INTO quota_snapshots(snapshot_id, updated_at, payload_json)
    VALUES (?, ?, ?)
  `).run(snapshotId, snapshot.updatedAt, JSON.stringify(snapshot))
  const oldest = new Date(now() - QUOTA_SNAPSHOT_RETENTION_MS).toISOString()
  database.prepare('DELETE FROM quota_snapshots WHERE updated_at < ?').run(oldest)
  database.prepare(`
    DELETE FROM quota_snapshots
    WHERE snapshot_id NOT IN (
      SELECT snapshot_id FROM quota_snapshots ORDER BY rowid DESC LIMIT ?
    )
  `).run(MAX_QUOTA_SNAPSHOTS)
  return true
}

function normalizeQuotaSnapshot(value: unknown): HistoryQuotaSnapshot | null {
  const raw = asRecord(value)
  if (!raw) return null
  if (typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))) return null
  if (!Array.isArray(raw.providers)) return null
  const providers: HistoryQuotaProvider[] = []
  for (const item of raw.providers.slice(0, MAX_QUOTA_PROVIDERS)) {
    const provider = asRecord(item)
    if (!provider) continue
    const id = safeText(provider.id)
    const name = safeText(provider.name)
    if (!id || !name || !Array.isArray(provider.windows)) continue
    const windows: HistoryQuotaWindow[] = []
    // Windows kept after a failed refresh are stale readings; never persist
    // them as if they were measured at this snapshot's time.
    const retained = provider.stale === true ? [] : provider.windows
    for (const entry of retained.slice(0, MAX_QUOTA_WINDOWS)) {
      const window = asRecord(entry)
      if (!window) continue
      const windowId = safeText(window.id)
      const label = safeText(window.label)
      const remaining = Number(window.remainingPercent)
      if (!windowId || !label || !Number.isFinite(remaining)) continue
      // Clamp instead of dropping so one out-of-range reading cannot erase a
      // provider's whole window list from the stored snapshot.
      const remainingClamped = Math.min(100, Math.max(0, remaining))
      const resetsAt = typeof window.resetsAt === 'string' && Number.isFinite(Date.parse(window.resetsAt))
        ? new Date(window.resetsAt).toISOString()
        : undefined
      windows.push({ id: windowId, label, remainingPercent: remainingClamped, ...(resetsAt ? { resetsAt } : {}) })
    }
    providers.push({
      id,
      name,
      ...(typeof provider.plan === 'string' && provider.plan.trim() ? { plan: safeText(provider.plan) } : {}),
      windows,
    })
  }
  return { updatedAt: new Date(raw.updatedAt).toISOString(), providers }
}

function parseQuotaSnapshot(value: unknown): HistoryQuotaSnapshot | null {
  if (typeof value !== 'string') return null
  try { return normalizeQuotaSnapshot(JSON.parse(value)) } catch { return null }
}
