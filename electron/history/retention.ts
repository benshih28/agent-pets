// 保留期修剪與清除。
import { asInteger, changedCount, type SqliteStore } from '../storage/sqlite.ts'
import { LOCAL_USAGE_CUTOFF_KEY, writeMetadata } from './metadata.ts'
import type { SessionSearchIndex } from './search-index.ts'

export function pruneEvents(database: SqliteStore, cutoff: number): number {
  return changedCount(database.prepare('DELETE FROM events WHERE occurred_at < ?').run(cutoff))
}

export interface PruneStep { events: number, sessions: number, more: boolean }

export function pruneExpired(database: SqliteStore, searchIndex: SessionSearchIndex, cutoff: number, limit: number): PruneStep {
  return database.transaction(() => {
    const events = changedCount(database.prepare(`
      DELETE FROM events WHERE rowid IN (
        SELECT rowid FROM events WHERE occurred_at < ? LIMIT ?
      )
    `).run(cutoff, limit))
    // Pick the expired set once, then delete sessions, timelines and search entries by it so no batch boundary leaves orphan rows.
    const expired = expiredSessions(database, cutoff, limit)
    let sessions = 0
    if (expired.length > 0) {
      const pks = JSON.stringify(expired.map(row => row.pk))
      database.prepare('DELETE FROM session_timeline WHERE session_pk IN (SELECT value FROM json_each(?))').run(pks)
      searchIndex.remove(expired.map(row => row.rowid))
      sessions = changedCount(database.prepare('DELETE FROM sessions WHERE session_pk IN (SELECT value FROM json_each(?))').run(pks))
    }
    const sessionUsage = changedCount(database.prepare(`
      DELETE FROM session_model_usage WHERE rowid IN (
        SELECT rowid FROM session_model_usage WHERE last_at < ? LIMIT ?
      )
    `).run(cutoff, limit))
    return { events, sessions, more: events >= limit || sessions >= limit || sessionUsage >= limit }
  })
}

// Pets are walked with MIN(pet_id) > ? seeks on the (pet_id, last_seen_at) index, so no separate last_seen_at index is needed on the hot table.
function expiredSessions(database: SqliteStore, cutoff: number, limit: number): Array<{ pk: string, rowid: number }> {
  const expired: Array<{ pk: string, rowid: number }> = []
  let pet = database.prepare('SELECT MIN(pet_id) AS pet FROM sessions').get()?.pet
  while (typeof pet === 'string' && expired.length < limit) {
    const rows = database.prepare(`
      SELECT rowid AS session_rowid, session_pk FROM sessions INDEXED BY idx_history_sessions_pet_seen
      WHERE pet_id = ? AND last_seen_at < ? ORDER BY last_seen_at, session_pk LIMIT ?
    `).all(pet, cutoff, limit - expired.length)
    for (const row of rows) expired.push({ pk: String(row.session_pk), rowid: asInteger(row.session_rowid) })
    pet = database.prepare('SELECT MIN(pet_id) AS pet FROM sessions WHERE pet_id > ?').get(pet)?.pet
  }
  return expired
}

export async function pruneInBatches(
  step: () => PruneStep,
  isOpen: () => boolean,
  yieldToEventLoop: () => Promise<void>,
): Promise<{ events: number, sessions: number }> {
  let events = 0
  let sessions = 0
  while (isOpen()) {
    const result = step()
    events += result.events
    sessions += result.sessions
    if (!result.more) break
    await yieldToEventLoop()
  }
  return { events, sessions }
}

/** 清掉所有紀錄，並把本機用量的起算點設為現在，重掃時舊紀錄不會回來。 */
export function clearHistory(database: SqliteStore, searchIndex: SessionSearchIndex, now: () => number): void {
  database.transaction(() => {
    database.exec('DELETE FROM events; DELETE FROM sessions; DELETE FROM daily_stats; DELETE FROM daily_model_stats; DELETE FROM quota_snapshots; DELETE FROM session_timeline; DELETE FROM session_model_usage;')
    searchIndex.clear()
    writeMetadata(database, LOCAL_USAGE_CUTOFF_KEY, String(now()))
  })
}
