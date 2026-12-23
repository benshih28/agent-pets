import type { SqliteStore } from '../storage/sqlite.ts'

const MAX_SEARCH_MATCHES = 2000

/** sessions 的 FTS5 trigram 索引；rowid 對應 sessions.rowid。沒有 FTS5 時所有操作都是 no-op。 */
export class SessionSearchIndex {
  private readonly database: SqliteStore
  private indexed = false

  constructor(database: SqliteStore) {
    this.database = database
  }

  ensure(): void {
    const existed = this.database.hasTable('session_search')
    try {
      this.database.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS session_search USING fts5(
          session_pk UNINDEXED, text, tokenize = 'trigram'
        )
      `)
    } catch {
      this.indexed = false
      return
    }
    this.indexed = true
    if (!existed) {
      this.database.exec(`
        INSERT INTO session_search(rowid, session_pk, text)
        SELECT rowid, session_pk, project_label || char(10) || agent_id || char(10) || adapter_id FROM sessions
      `)
    }
  }

  write(rowid: number, sessionPk: string, label: string, agentId: string, adapterId: string, replace: boolean): void {
    if (!this.indexed || rowid <= 0) return
    if (replace) this.database.prepare('DELETE FROM session_search WHERE rowid = ?').run(rowid)
    this.database.prepare('INSERT INTO session_search(rowid, session_pk, text) VALUES (?, ?, ?)')
      .run(rowid, sessionPk, `${label}\n${agentId}\n${adapterId}`)
  }

  // null means filter with the ordered LIKE scan instead: no FTS5, a term shorter than one trigram, or too many matches.
  match(search: string | undefined): string[] | null {
    if (!search || !this.indexed || [...search].length < 3) return null
    const rows = this.database.prepare('SELECT session_pk FROM session_search WHERE session_search MATCH ? LIMIT ?')
      .all(`"${search.replace(/"/g, '""')}"`, MAX_SEARCH_MATCHES + 1)
    return rows.length > MAX_SEARCH_MATCHES ? null : rows.map(row => String(row.session_pk))
  }

  remove(rowids: readonly number[]): void {
    if (!this.indexed) return
    this.database.prepare('DELETE FROM session_search WHERE rowid IN (SELECT value FROM json_each(?))')
      .run(JSON.stringify(rowids))
  }

  clear(): void {
    if (this.indexed) this.database.exec('DELETE FROM session_search')
  }
}
