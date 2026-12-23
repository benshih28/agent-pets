import { mkdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

export interface SqliteRow {
  [column: string]: unknown
}

export interface SqliteRunResult {
  changes: number | bigint
  lastInsertRowid?: number | bigint
}

export interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult
  get(...params: unknown[]): SqliteRow | undefined
  all(...params: unknown[]): SqliteRow[]
}

interface Connection {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  close(): void
  isTransaction?: boolean
}

export interface SqlitePragmaState {
  journalMode: string
  /** 0 = OFF, 1 = NORMAL, 2 = FULL, 3 = EXTRA */
  synchronous: number
}

export interface SchemaMigration {
  version: number
  name: string
  /** 只寫入供人工診斷，不拿來比對；預設等於 name。 */
  checksum?: string
  up(): void
}

/** `always` 每次開啟都跑，必須冪等；用來補齊版本標記遺失或只套用一半的結構。 */
export type SchemaStep = SchemaMigration | { always(): void }

export interface SqliteStoreOptions {
  /** WAL 模式下把 synchronous 降為 NORMAL：只有斷電可能遺失最後幾筆提交。 */
  relaxedSync?: boolean
}

export class SqliteBusyError extends Error {
  constructor() {
    super('SQLite database has an open transaction')
    this.name = 'SqliteBusyError'
  }
}

export function asInteger(value: unknown, fallback = 0): number {
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : fallback
}

export function changedCount(result: SqliteRunResult): number {
  return asInteger(result.changes)
}

function connect(filePath: string): Connection {
  // 執行期才載入，沒有 node:sqlite 的環境只會讓使用資料庫的服務失敗，不會擋住整個 app。
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync?: new (path: string) => Connection }
  if (!DatabaseSync) throw new Error('SQLite is unavailable in this runtime')
  mkdirSync(dirname(filePath), { recursive: true })
  return new DatabaseSync(filePath)
}

/** 一個資料庫檔案的連線、敘述快取、交易與結構版本；各 store 只寫自己的 SQL。 */
export class SqliteStore {
  readonly pragmas: SqlitePragmaState
  private readonly connection: Connection
  // SQL 字串都是原始碼內的有限常數集合，快取不會無限成長。
  private readonly statements = new Map<string, SqliteStatement>()
  private readonly appliedVersions = new Set<number>()
  private depth = 0
  private open = true

  constructor(filePath: string, { relaxedSync = false }: SqliteStoreOptions = {}) {
    this.connection = connect(filePath)
    this.pragmas = this.initialize(() => {
      this.connection.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;')
      const journalMode = String(this.pragma('journal_mode') ?? '').toLowerCase()
      if (relaxedSync && journalMode === 'wal') this.connection.exec('PRAGMA synchronous = NORMAL;')
      return { journalMode, synchronous: Number(this.pragma('synchronous') ?? -1) }
    })
  }

  /** 開啟後的準備工作；失敗一定先關閉連線，檔案才能被改名或重試。 */
  initialize<T>(work: () => T): T {
    try {
      return work()
    } catch (error) {
      this.close()
      throw error
    }
  }

  get isOpen(): boolean {
    return this.open
  }

  get inTransaction(): boolean {
    return this.depth > 0
  }

  exec(sql: string): void {
    this.connection.exec(sql)
  }

  /** 同一段 SQL 只編譯一次。 */
  prepare(sql: string): SqliteStatement {
    let statement = this.statements.get(sql)
    if (!statement) {
      statement = this.connection.prepare(sql)
      this.statements.set(sql, statement)
    }
    return statement
  }

  /** 可重入：外層已開啟交易時內層直接併入，失敗由最外層統一 ROLLBACK。 */
  transaction<T>(work: () => T): T {
    if (this.depth > 0) return this.nested(work)
    this.connection.exec('BEGIN IMMEDIATE')
    try {
      const result = this.nested(work)
      this.connection.exec('COMMIT')
      return result
    } catch (error) {
      try { this.connection.exec('ROLLBACK') } catch {}
      throw error
    }
  }

  /** 失敗只復原這一段，外層交易可以繼續。 */
  savepoint<T>(work: () => T): T {
    if (this.depth === 0) return this.transaction(work)
    const name = `sp_${this.depth}`
    this.connection.exec(`SAVEPOINT ${name}`)
    try {
      const result = this.nested(work)
      this.connection.exec(`RELEASE ${name}`)
      return result
    } catch (error) {
      try { this.connection.exec(`ROLLBACK TO ${name}; RELEASE ${name}`) } catch {}
      throw error
    }
  }

  /**
   * 依序執行；每個已知版本恰好套用一次，與它的標記在同一個交易內。
   * 較新的未知版本會被忽略；中間缺少標記的版本會補跑，所以 up 必須能在較新的結構上執行。
   */
  migrate(steps: readonly SchemaStep[], now: () => number): void {
    this.connection.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL,
        checksum TEXT NOT NULL
      );
    `)
    for (const row of this.connection.prepare('SELECT version FROM schema_migrations').all()) {
      this.appliedVersions.add(asInteger(row.version))
    }
    for (const step of steps) {
      if ('always' in step) {
        step.always()
        continue
      }
      if (this.hasMigration(step.version)) continue
      this.transaction(() => {
        // 拿到寫入鎖後再查一次：另一個連線可能剛套用過同一步。
        if (this.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(step.version)) return
        step.up()
        this.prepare('INSERT INTO schema_migrations(version, name, applied_at, checksum) VALUES (?, ?, ?, ?)')
          .run(step.version, step.name, now(), step.checksum ?? step.name)
      })
      this.appliedVersions.add(step.version)
    }
  }

  hasMigration(version: number): boolean {
    return this.appliedVersions.has(version)
  }

  hasTable(name: string): boolean {
    return Boolean(this.connection.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
  }

  addMissingColumns(table: string, definitions: Readonly<Record<string, string>>): void {
    const existing = new Set(this.connection.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name)))
    for (const [column, definition] of Object.entries(definitions)) {
      if (!existing.has(column)) this.connection.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    }
  }

  quickCheck(): boolean {
    const row = this.connection.prepare('PRAGMA quick_check(1)').get()
    return !row || Object.values(row)[0] === 'ok'
  }

  /** VACUUM 會重寫整個檔案且不能在交易內跑；只能由使用者觸發的整理流程呼叫，有開啟中的交易就拒絕，不重試。 */
  compact(): void {
    if (this.inTransaction || this.connection.isTransaction === true) throw new SqliteBusyError()
    this.connection.exec('PRAGMA optimize')
    this.connection.exec('VACUUM')
    this.connection.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  }

  close(): void {
    if (!this.open) return
    this.open = false
    this.statements.clear()
    this.connection.close()
  }

  private nested<T>(work: () => T): T {
    this.depth += 1
    try {
      return work()
    } finally {
      this.depth -= 1
    }
  }

  private pragma(name: string): unknown {
    return this.connection.prepare(`PRAGMA ${name}`).get()?.[name]
  }
}

/** 主檔 + -wal：未 checkpoint 的資料在 -wal 裡，只算頁數會低估。-shm 不計。 */
export function sqliteFootprintBytes(filePath: string): number {
  let total = 0
  for (const path of [filePath, `${filePath}-wal`]) {
    try { total += statSync(path).size } catch { /* 檔案不存在即為 0 */ }
  }
  return total
}
