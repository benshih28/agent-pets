import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import { pluginNoEgressProxy } from '../electron/plugin-session-egress.ts'

function portOf(rules: string): number {
  const match = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(rules)
  assert.ok(match, rules)
  return Number(match[1])
}

test('the no-egress proxy is one memoised loopback endpoint with no loopback bypass', async () => {
  const first = await pluginNoEgressProxy()
  assert.equal(await pluginNoEgressProxy(), first)
  assert.equal(first.mode, 'fixed_servers')
  assert.equal(first.proxyBypassRules, '<-loopback>')
  assert.ok(portOf(first.proxyRules) > 1)
})

test('the proxy port is owned by this process: nobody else can bind it, and every connection is closed at once', async () => {
  const port = portOf((await pluginNoEgressProxy()).proxyRules)
  await assert.rejects(new Promise<void>((resolve, reject) => {
    const other = net.createServer()
    other.once('error', reject)
    other.listen(port, '127.0.0.1', () => other.close(() => resolve()))
  }), { code: 'EADDRINUSE' })
  const outcome = await new Promise<string>(resolve => {
    const socket = net.connect(port, '127.0.0.1')
    let received = 0
    socket.on('data', chunk => { received += chunk.length })
    socket.on('close', () => resolve(`closed after ${received} bytes`))
    socket.on('error', () => {})
    socket.write('GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n')
  })
  assert.equal(outcome, 'closed after 0 bytes')
})
