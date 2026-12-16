import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import { createPortInventory } from '../electron/port-inventory.ts'

const SUPPORTED: ReadonlySet<string> = new Set(['darwin', 'linux', 'win32'])

function listen(host: string): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, host, () => resolve(server))
  })
}

function portOf(server: net.Server): number {
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return address.port
}

test('lists real listening sockets of this process', { skip: !SUPPORTED.has(process.platform) }, async t => {
  const loopback = await listen('127.0.0.1')
  const wildcard = await listen('0.0.0.0')
  t.after(() => {
    loopback.close()
    wildcard.close()
  })
  const snapshot = await createPortInventory().list()
  const expectations = [
    { port: portOf(loopback), bind: 'loopback' },
    { port: portOf(wildcard), bind: 'all' },
  ]
  const earliestStart = Date.now() - process.uptime() * 1000 - 5000
  for (const expected of expectations) {
    const entry = snapshot.entries.find(candidate => candidate.port === expected.port && candidate.pid === process.pid)
    assert.ok(entry, `entry for port ${expected.port}`)
    assert.equal(entry.ownedByCurrentUser, true)
    assert.equal(entry.bind, expected.bind)
    assert.match(entry.processName ?? '', /^node/i)
    if (process.platform !== 'win32') assert.equal(typeof entry.startedAt, 'number')
    if (entry.startedAt !== null) {
      assert.ok(entry.startedAt >= earliestStart, 'startedAt not before process start')
      assert.ok(entry.startedAt <= Date.now(), 'startedAt not in the future')
    }
  }
})
