import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { HistoryStore } from '../electron/history.ts'
import { ProgressionStore } from '../electron/progression.ts'
import { tempDirectory } from './support/temp-dir.mts'

// 這些列已經寫進使用者的資料庫；版本、名稱與 checksum 一旦發布就不能改。
const HISTORY = [
  [1, 'history-v1', 'history-v1'],
  [2, 'history-local-usage-cutoff', 'history-local-usage-cutoff'],
  [3, 'history-global-local-usage', 'history-global-local-usage'],
  [4, 'history-unique-terminal-sessions', 'history-unique-terminal-sessions'],
  [5, 'history-daily-summary-covering-index', 'history-daily-summary-covering-index'],
  [6, 'history-token-cache-split', 'history-token-cache-split'],
  [7, 'history-partial-success-indexes', 'history-partial-success-indexes'],
  [8, 'history-token-model-breakdown', 'history-token-model-breakdown'],
  [9, 'history-session-timeline', 'history-session-timeline'],
]
const PROGRESSION = [
  [1, 'progression-v1', 'v1'],
  [2, 'progression-pet-idempotency', 'v1-pet-idempotency'],
  [3, 'progression-activity-last-seen-index', 'v1-activity-index'],
]

for (const [label, open, expected] of [
  ['history', (file: string) => new HistoryStore(file), HISTORY],
  ['progression', (file: string) => new ProgressionStore(file), PROGRESSION],
] as const) {
  test(`${label} schema markers are frozen, and a database carrying them still opens`, t => {
    const file = path.join(tempDirectory(t, 'agent-pets-schema-'), `${label}.sqlite`)
    const markers = () => {
      const raw = new DatabaseSync(file)
      const rows = raw.prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version').all()
      raw.close()
      return rows.map(row => [row.version, row.name, row.checksum])
    }
    open(file).close()
    assert.deepEqual(markers(), expected)
    open(file).close()
    assert.deepEqual(markers(), expected)
  })
}
