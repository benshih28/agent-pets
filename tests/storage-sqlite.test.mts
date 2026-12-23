import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { SqliteStore, type SchemaStep, type SqliteStoreOptions } from '../electron/storage/sqlite.ts'
import { HistoryStore } from '../electron/history.ts'
import { tempDirectory } from './support/temp-dir.mts'

function openStore(t: TestContext, options: SqliteStoreOptions = {}) {
  const directory = tempDirectory(t, 'agent-pets-storage-')
  const file = path.join(directory, 'nested', 'store.sqlite')
  const opened: SqliteStore[] = []
  const open = () => {
    const store = new SqliteStore(file, options)
    opened.push(store)
    return store
  }
  t.after(() => { for (const store of opened) store.close(); })
  return { file, open }
}

const table = (store: SqliteStore) => store.prepare('SELECT v FROM t ORDER BY v').all().map(row => row.v)

test('one SQL string is compiled once per connection', t => {
  const store = openStore(t).open()
  assert.equal(store.prepare('SELECT 1'), store.prepare('SELECT 1'))
  assert.notEqual(store.prepare('SELECT 1'), store.prepare('SELECT 2'))
})

test('pragmas: relaxed sync applies only on request', t => {
  assert.deepEqual(openStore(t, { relaxedSync: true }).open().pragmas, { journalMode: 'wal', synchronous: 1 })
  assert.deepEqual(openStore(t).open().pragmas, { journalMode: 'wal', synchronous: 2 })
})

test('nested transactions join the outer one; a savepoint undoes only itself', t => {
  const store = openStore(t).open()
  store.exec('CREATE TABLE t(v INTEGER)')
  const insert = (v: number) => store.prepare('INSERT INTO t VALUES (?)').run(v)
  store.transaction(() => {
    insert(1)
    store.transaction(() => insert(2))
    assert.throws(() => store.savepoint(() => { insert(3); throw new Error('item') }), /item/)
    assert.equal(store.inTransaction, true)
    insert(4)
  })
  assert.deepEqual(table(store), [1, 2, 4])
  assert.throws(() => store.transaction(() => { store.transaction(() => insert(5)); throw new Error('outer') }), /outer/)
  assert.deepEqual(table(store), [1, 2, 4])
  assert.equal(store.inTransaction, false)
})

test('a failed initialize closes the connection and rethrows', t => {
  const { file, open } = openStore(t)
  const store = open()
  assert.throws(() => store.initialize(() => { throw new Error('bad schema') }), /bad schema/)
  assert.equal(store.isOpen, false)
  assert.throws(() => store.exec('SELECT 1'))
  fs.rmSync(file)
})

test('migrations: each known version runs once, gaps re-run, newer versions are ignored', t => {
  const { open } = openStore(t)
  const ran: string[] = []
  const steps = (failAt = 0): SchemaStep[] => [
    { always: () => { ran.push('always') } },
    ...[1, 2, 3].map(version => ({
      version,
      name: `step-${version}`,
      ...(version === 2 ? { checksum: 'custom' } : {}),
      up: () => {
        ran.push(`v${version}`)
        store.exec('CREATE TABLE IF NOT EXISTS t(v INTEGER)')
        store.prepare('INSERT INTO t VALUES (?)').run(version)
        if (version === failAt) throw new Error('step failed')
      },
    })),
  ]
  let store = open()
  const reopen = () => { store.close(); store = open(); ran.length = 0 }

  assert.throws(() => store.migrate(steps(3), () => 7), /step failed/)
  assert.deepEqual(table(store), [1, 2], 'the failed step rolled back, earlier steps stayed')

  reopen()
  store.migrate(steps(), () => 8)
  assert.deepEqual(ran, ['always', 'v3'])
  assert.deepEqual(store.prepare('SELECT * FROM schema_migrations').all().map(row => ({ ...row })), [
    { version: 1, name: 'step-1', applied_at: 7, checksum: 'step-1' },
    { version: 2, name: 'step-2', applied_at: 7, checksum: 'custom' },
    { version: 3, name: 'step-3', applied_at: 8, checksum: 'step-3' },
  ])

  store.exec("DELETE FROM schema_migrations WHERE version = 2; INSERT INTO schema_migrations VALUES (99, 'future', 1, 'x')")
  reopen()
  store.migrate(steps(), () => 9)
  assert.deepEqual(ran, ['always', 'v2'])
  assert.equal(store.hasMigration(99), true)
})

test('a step another connection applied after this one opened is not applied twice', t => {
  const { open } = openStore(t)
  const first = open()
  const second = open()
  const steps = (store: SqliteStore): SchemaStep[] => [{
    version: 1,
    name: 'only',
    up: () => { store.exec('CREATE TABLE t(v INTEGER)') },
  }]
  // 第二個連線讀完版本清單之後，第一個連線才套用。
  second.migrate([{ always: () => first.migrate(steps(first), () => 1) }, ...steps(second)], () => 2)
  assert.equal(second.hasMigration(1), true)
  assert.equal(second.prepare('SELECT applied_at FROM schema_migrations').get()!.applied_at, 1)
})

test('history batch commits nested writes once and rolls back as a unit', (t) => {
  const directory = tempDirectory(t, 'agent-pets-batch-')
  const now = Date.UTC(2026, 7, 13, 1, 0, 0)
  const store = new HistoryStore(path.join(directory, 'history.sqlite'), { now: () => now })
  t.after(() => store.close())

  const usage = (id: string) => ({
    adapterId: 'codex',
    agentId: 'codex',
    sessionId: 'session-1',
    sourceEventId: id,
    occurredAt: now - 1_000,
    input: 10,
    output: 5,
    quality: 'exact' as const,
  })

  const imported = store.batch(() => Number(store.recordTokenUsage(usage('a'))) + Number(store.recordTokenUsage(usage('b'))))
  assert.equal(imported, 2)

  assert.throws(() => store.batch(() => {
    store.recordTokenUsage(usage('c'))
    throw new Error('abort batch')
  }), /abort batch/)
  assert.equal(store.recordTokenUsage(usage('c')), true)
  assert.equal(store.recordTokenUsage(usage('a')), false)
  assert.equal(store.getSummary().totals.tokenInput, 30)
})

test('a migration and its marker commit together: a marker that cannot be written undoes the step', t => {
  const store = openStore(t).open()
  store.migrate([], () => 1)
  store.exec("CREATE TRIGGER refuse_marker BEFORE INSERT ON schema_migrations BEGIN SELECT RAISE(ABORT, 'marker refused'); END")
  assert.throws(() => store.migrate([{ version: 1, name: 'step', up: () => { store.exec('CREATE TABLE t(v INTEGER)') } }], () => 1), /marker refused/)
  assert.equal(store.hasTable('t'), false)
  assert.equal(store.hasMigration(1), false)
})
