import { randomBytes } from 'node:crypto'
import { asInteger, changedCount, type SchemaStep, type SqliteRow, type SqliteStore } from '../storage/sqlite.ts'
import type { ProjectIdentity } from './identity.ts'
import type { ProjectRecord } from './rules.ts'

const MAX_PROJECTS = 256

function toRecord(row: SqliteRow): ProjectRecord {
  return {
    projectId: row.project_id,
    displayName: row.display_name,
    lastSeenAt: asInteger(row.last_seen_at),
    petId: row.pet_id,
  }
}

export class ProjectBindingTables {
  private readonly database: SqliteStore

  constructor(database: SqliteStore) {
    this.database = database
  }

  readSettings(): { salt: string; enabled: boolean } {
    const metadata = this.database.prepare('SELECT value FROM metadata WHERE key = ?')
    const salt = metadata.get('salt')?.value
    if (typeof salt !== 'string' || salt.length < 16) throw new Error('Project routing salt is invalid')
    return { salt, enabled: metadata.get('enabled')?.value !== '0' }
  }

  writeEnabled(value: boolean): void {
    this.database.prepare(`
      INSERT INTO metadata(key, value) VALUES ('enabled', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(value ? '1' : '0')
  }

  upsertProject(identity: ProjectIdentity, seenAt: number): void {
    this.database.transaction(() => {
      this.database.prepare(`
        INSERT INTO projects(project_id, display_name, created_at, last_seen_at, archived_at)
        VALUES (?, ?, ?, ?, NULL)
        ON CONFLICT(project_id) DO UPDATE SET
          display_name = excluded.display_name,
          last_seen_at = excluded.last_seen_at,
          archived_at = NULL
      `).run(identity.projectId, identity.displayName, seenAt, seenAt)
    })
  }

  listProjects(): ProjectRecord[] {
    return this.database.prepare(`
      SELECT projects.project_id, projects.display_name, projects.last_seen_at,
             project_pet_bindings.pet_id
      FROM projects
      LEFT JOIN project_pet_bindings ON project_pet_bindings.project_id = projects.project_id
      WHERE projects.archived_at IS NULL
      ORDER BY projects.last_seen_at DESC, projects.display_name COLLATE NOCASE ASC
      LIMIT ?
    `).all(MAX_PROJECTS).map(toRecord)
  }

  findProject(projectId: string): ProjectRecord | null {
    const row = this.database.prepare(`
      SELECT projects.project_id, projects.display_name, projects.last_seen_at,
             project_pet_bindings.pet_id
      FROM projects
      LEFT JOIN project_pet_bindings ON project_pet_bindings.project_id = projects.project_id
      WHERE projects.project_id = ? AND projects.archived_at IS NULL
    `).get(projectId)
    return row ? toRecord(row) : null
  }

  boundPet(projectId: string): unknown {
    return this.database.prepare(
      'SELECT pet_id FROM project_pet_bindings WHERE project_id = ?',
    ).get(projectId)?.pet_id
  }

  writeBinding(projectId: string, petId: string | null, timestamp: () => number): void {
    this.database.transaction(() => {
      if (petId === null) {
        this.database.prepare('DELETE FROM project_pet_bindings WHERE project_id = ?').run(projectId)
      } else {
        const now = timestamp()
        this.database.prepare(`
          INSERT INTO project_pet_bindings(project_id, pet_id, created_at, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(project_id) DO UPDATE SET pet_id = excluded.pet_id, updated_at = excluded.updated_at
        `).run(projectId, petId, now, now)
      }
    })
  }

  archive(projectId: string, archivedAt: number): boolean {
    return changedCount(this.database.prepare(
      'UPDATE projects SET archived_at = ? WHERE project_id = ? AND archived_at IS NULL',
    ).run(archivedAt, projectId)) > 0
  }

  schemaSteps(): SchemaStep[] {
    return [
      {
        always: () => {
          this.database.exec(`
            CREATE TABLE IF NOT EXISTS metadata(
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS projects(
              project_id TEXT PRIMARY KEY,
              display_name TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              last_seen_at INTEGER NOT NULL,
              archived_at INTEGER
            );
            CREATE TABLE IF NOT EXISTS project_pet_bindings(
              project_id TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
              pet_id TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
          `)
          const existingSalt = this.database.prepare('SELECT value FROM metadata WHERE key = ?').get('salt')?.value
          if (typeof existingSalt !== 'string' || existingSalt.length < 16) {
            this.database.transaction(() => {
              this.database.prepare(`
                INSERT INTO metadata(key, value) VALUES ('salt', ?)
                ON CONFLICT(key) DO NOTHING
              `).run(randomBytes(16).toString('hex'))
            })
          }
        },
      },
      {
        version: 1,
        name: 'project-routing-v1',
        up: () => {},
      },
    ]
  }
}
