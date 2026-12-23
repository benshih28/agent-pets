import { createRequire } from 'node:module'

// mulberry32：固定種子讓失敗的序列可以原樣重跑。
export function seededRandom(seed: number) {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (bound: number): number => Math.floor(next() * bound)
  return {
    int,
    chance: (probability: number): boolean => next() < probability,
    pick: <T,>(items: readonly T[]): T => items[int(items.length)]!,
  }
}

type Database = {
  prepare(sql: string): { all(...params: unknown[]): Record<string, unknown>[] }
  close(): void
}

export function queryDatabase<T>(path: string, work: (all: Database['prepare']) => T): T {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (path: string) => Database }
  const database = new DatabaseSync(path)
  try {
    return work(sql => database.prepare(sql))
  } finally {
    database.close()
  }
}

/** 結構與所有資料列；列的順序正規化，只比內容。 */
export function dumpDatabase(path: string): Record<string, unknown> {
  return queryDatabase(path, prepare => {
    const schema = prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all()
    const tables = schema.filter(entry => entry.type === 'table').map(entry => String(entry.name))
    return {
      schema: schema.map(entry => ({ ...entry })),
      rows: Object.fromEntries(tables.map(table => [
        table,
        prepare(`SELECT * FROM "${table}"`).all().map(row => JSON.stringify(row)).sort(),
      ])),
    }
  })
}
