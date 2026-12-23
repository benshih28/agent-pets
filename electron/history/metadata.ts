import type { SqliteStore } from '../storage/sqlite.ts'

export const ACHIEVEMENT_RECONCILED_KEY = 'achievement_reconciled_at'
export const LOCAL_USAGE_CUTOFF_KEY = 'local_usage_cutoff_at'

export function readMetadata(database: SqliteStore, key: string): unknown {
  return database.prepare('SELECT value FROM history_metadata WHERE key = ?').get(key)?.value
}

export function writeMetadata(database: SqliteStore, key: string, value: string): void {
  database.prepare(`
    INSERT INTO history_metadata(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value)
}
