import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { PowerMonitor } from 'electron'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import type { PermissionRequestView } from '#shared/types/permission.ts'
import { createPermissionService } from '../electron/main/permission-service.ts'
import { tempDirectory } from './support/temp-dir.mts'

const TOKEN = 'a'.repeat(64)
const settle = () => new Promise(resolve => setImmediate(resolve))

async function setup(t: TestContext) {
  const directory = tempDirectory(t, 'permission-service-')
  const power = new EventEmitter()
  const log: string[] = []
  const shown: PermissionRequestView[][] = []
  const optIn: Array<number | null> = []
  const flags = { ready: true, petVisible: true, failOptIn: false }
  const preferences = { permissionBubbleEnabled: true, claudePermissionRespondEnabled: true, claudePermissionWaitSeconds: 45 } as DesktopPreferences
  let server: Server | null = null
  const service = createPermissionService({
    auditPath: () => join(directory, 'audit.jsonl'),
    legacyAuditPath: () => join(directory, 'audit.json'),
    servers: { listen: (_id, next) => { server = next; next.listen(0, '127.0.0.1') } },
    platform: 'linux',
    shortcuts: {
      register: accelerator => { log.push(`register:${accelerator}`); return true },
      unregister: accelerator => { log.push(`unregister:${accelerator}`) },
      isRegistered: () => false,
    },
    isAppReady: () => flags.ready,
    powerMonitor: power as unknown as PowerMonitor,
    preferences: () => preferences,
    isPetVisible: () => flags.petVisible,
    expandPet: () => { log.push('expand') },
    onRequestsChanged: requests => { log.push(`notify:${requests.length}`) },
    onAttentionToggled: () => { log.push('attention') },
    broadcast: requests => { shown.push(requests) },
    syncClaudeOptIn: seconds => {
      if (flags.failOptIn) throw Object.assign(new Error('x'), { code: 'EACCES' })
      optIn.push(seconds)
    },
    logWarn: message => { log.push(message) },
  })
  t.after(() => service.close())
  service.start(TOKEN)
  service.applyClaudeRespond(preferences)
  const listening = server as Server | null
  assert.ok(listening)
  if (!listening.listening) await new Promise(resolve => listening.once('listening', resolve))
  const ask = (source: 'claude' | 'opencode-cli') => {
    const result = service.broker()!.createRequest(source, {
      requestId: `${source}-request`, agentId: 'agent', sessionId: 'session', generation: 1,
      action: 'Run a tool', description: 'Once.', risk: 'low', responseHandle: { id: 1 },
    })
    assert.equal(result.ok, true)
  }
  return { service, log, shown, optIn, flags, preferences, power, ask, port: (listening.address() as AddressInfo).port }
}

test('a request expands the pet, notifies and is shown; going away toggles attention back', async t => {
  const h = await setup(t)
  assert.equal(h.service.hasActiveRequests(), false)
  h.ask('opencode-cli')
  await settle()
  assert.equal(h.service.hasActiveRequests(), true)
  assert.equal(h.service.hasAttention(), true)
  assert.deepEqual(h.log.filter(entry => !entry.startsWith('register')), ['expand', 'attention', 'notify:1'])
  assert.equal(h.shown.at(-1)?.length, 1)
  h.log.length = 0
  h.power.emit('lock-screen')
  await settle()
  assert.equal(h.service.hasActiveRequests(), false)
  assert.equal(h.service.hasAttention(), false)
  assert.ok(h.log.includes('attention') && !h.log.includes('expand'))
  assert.equal(h.service.listAudit(10)[0].terminalReason, 'system_lock')
  h.service.clearAudit()
  assert.deepEqual(h.service.listAudit(10), [])
})

test('global shortcuts exist only while the pet shows the top request', async t => {
  const h = await setup(t)
  const registered = () => h.log.splice(0).filter(entry => entry.startsWith('register:')).length
  h.ask('opencode-cli')
  h.ask('claude')
  await settle()
  assert.equal(registered(), 0, 'nothing is shown yet')
  const [top, next] = h.service.broker()!.listRequests()
  h.service.reportShown(next.requestId)
  await settle()
  assert.equal(registered(), 0, 'the shown request is not the one a shortcut would answer')
  h.service.reportShown(top.requestId)
  await settle()
  assert.equal(registered(), 2)
  assert.ok(h.shown.at(-1)?.[0].hotkey)
  h.service.reportShown(null)
  await settle()
  assert.equal(registered(), 0)
  assert.equal(h.shown.at(-1)?.[0].hotkey, undefined, 'the queue list hides the request')
})

test('suspending cancels every request as well', async t => {
  const h = await setup(t)
  h.ask('claude')
  h.ask('opencode-cli')
  h.power.emit('suspend')
  assert.equal(h.service.hasActiveRequests(), false)
})

test('turning Claude answers off withdraws only Claude requests and removes the opt-in', async t => {
  const h = await setup(t)
  assert.deepEqual(h.optIn, [45])
  h.ask('claude')
  h.ask('opencode-cli')
  h.service.applyClaudeRespond({ ...h.preferences, claudePermissionRespondEnabled: false })
  assert.equal(h.service.isClaudeRespondEnabled(), false)
  assert.deepEqual(h.optIn, [45, null])
  assert.deepEqual(h.service.broker()?.listRequests().map(request => request.adapterId), ['opencode-cli'])
})

test('a failed opt-in file is logged and does not stop the setting from applying', async t => {
  const h = await setup(t)
  h.flags.failOptIn = true
  h.service.applyClaudeRespond({ ...h.preferences, claudePermissionRespondEnabled: false })
  assert.equal(h.service.isClaudeRespondEnabled(), false)
  assert.ok(h.log.some(entry => entry.includes('EACCES')))
})

test('shutdown answers pending requests while the server is still open; close ends the server and listeners', async t => {
  const h = await setup(t)
  h.ask('claude')
  h.service.shutdown()
  assert.equal(h.service.hasActiveRequests(), false)
  assert.equal((await fetch(`http://127.0.0.1:${h.port}/nope`)).ok, false)
  h.service.close()
  h.service.close()
  assert.equal(h.service.broker(), null)
  assert.equal(h.power.listenerCount('lock-screen') + h.power.listenerCount('suspend'), 0)
  await assert.rejects(fetch(`http://127.0.0.1:${h.port}/nope`))
})
