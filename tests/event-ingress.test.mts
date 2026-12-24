import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { type TestContext } from 'node:test'
import type { AgentStatusEvent } from '#shared/types/agent.ts'
import { LOCAL_WIRE_HEADERS, LOCAL_WIRE_PATHS } from '#shared/types/local-wire.ts'
import type { LocalServerListenStatus } from '../electron/local-server-listen.ts'
import { createEventIngress } from '../electron/main/event-ingress.ts'
import { makeAgentStatusEvent } from './support/agent-status-event.mts'
import { fakeWindowPair } from './support/window-pair.mts'

const TOKEN = 'b'.repeat(64)

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise(resolve => probe.close(resolve))
  return port
}

async function setup(t: TestContext) {
  const port = await freePort()
  const marker: string[] = []
  const received: AgentStatusEvent[] = []
  const { promise: listening, resolve: onListening } = Promise.withResolvers<void>()
  const errors = t.mock.method(console, 'error', () => undefined)
  const ingress = createEventIngress({
    windows: fakeWindowPair({}),
    servers: {
      verbose: false,
      ports: { event: port, permission: 0, presentation: 0 },
      register: () => ({
        port,
        onStatus: (status: LocalServerListenStatus) => { if (status.state === 'listening') onListening() },
        onPersistentFailure: () => undefined,
        attach: () => undefined,
      }),
    },
    hookMarker: { listening: () => { marker.push('listening') }, clear: () => { marker.push('clear') } },
    transcripts: { configDir: () => '', hasTranscript: () => false, endedSessions: async () => new Set<string>(), locate: async () => null, probe: async () => null },
    normalize: value => ({ ok: true, event: value as AgentStatusEvent }),
    consumers: [
      { name: 'broken', handle: () => { throw new Error('boom') } },
      { name: 'good', handle: event => { received.push(event) } },
    ],
  })
  t.after(() => ingress.close())
  ingress.start(TOKEN)
  await listening
  return { ingress, marker, received, errors, port }
}

test('an event reaches every consumer and the session snapshot even when one consumer fails', async t => {
  const { ingress, marker, received, errors, port } = await setup(t)
  const receipt = ingress.waitForTestReceipt('live-test')
  await ingress.sendTestEvent('claude', 'live-test', 'thinking')
  await receipt
  assert.deepEqual(marker, ['listening'])
  assert.deepEqual(received.map(event => event.sessionId), ['live-test'])
  assert.equal(errors.mock.callCount(), 1)
  assert.deepEqual(ingress.sessions(), [], 'an integration test is not a session')
  await fetch(`http://127.0.0.1:${port}${LOCAL_WIRE_PATHS.events}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [LOCAL_WIRE_HEADERS.eventToken]: TOKEN },
    body: JSON.stringify(makeAgentStatusEvent('thinking', { sessionId: 'real' })),
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(ingress.sessions().map(entry => entry.sessionId), ['real'])
})

test('a receipt that never arrives times out', async t => {
  const { ingress } = await setup(t)
  await assert.rejects(ingress.waitForTestReceipt('nobody'), /not received/)
})

test('start is idempotent, and close really stops the server', async t => {
  const { ingress, port } = await setup(t)
  ingress.start('other-token')
  await ingress.sendTestEvent('claude', 'still-first-token', 'thinking')
  ingress.close()
  ingress.close()
  await assert.rejects(ingress.sendTestEvent('claude', 'x', 'thinking'))
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`))
})
