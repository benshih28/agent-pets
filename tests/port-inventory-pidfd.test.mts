import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import test from 'node:test'
import { createProcessControl } from '../electron/port-inventory-process-control.ts'
import { createPortInventory } from '../electron/port-inventory.ts'
import { loadPidfdApi } from '../electron/port-inventory/linux-pidfd.ts'
import type { PidfdApi } from '../electron/port-inventory/types.ts'

const STARTED = 1_700_000_000_000
const { ENOSYS, EPERM, ESRCH, EMFILE } = os.constants.errno

interface FakeOptions { open?: number; send?: number; identity?: () => number | null }

function fake(options: FakeOptions = {}) {
  const events: string[] = []
  const api: PidfdApi = {
    open: pid => { events.push(`open ${pid}`); return options.open ?? 7 },
    send: (fd, signal) => { events.push(`send ${fd} ${signal}`); return options.send ?? 0 },
    close: fd => { events.push(`close ${fd}`) },
  }
  const control = createProcessControl({
    platform: 'linux',
    pidfd: api,
    readIdentity: pid => { events.push(`read ${pid}`); return options.identity ? options.identity() : STARTED },
    kill: (pid, signal) => { events.push(`kill ${pid} ${signal}`) },
  })
  return { events, target: control.target(10, STARTED) }
}

const { SIGTERM, SIGKILL } = os.constants.signals

test('pidfd: open, then verify, then signal, and both stages use the one descriptor until close', async () => {
  const { events, target } = fake()
  assert.equal(await target.signal(false), 'sent')
  assert.equal(await target.signal(true), 'sent')
  target.close()
  target.close()
  assert.deepEqual(events, ['open 10', 'read 10', `send 7 ${SIGTERM}`, 'read 10', `send 7 ${SIGKILL}`, 'close 7'])
})

test('pidfd: a different or unreadable identity sends nothing and the descriptor is still closed', async () => {
  for (const identity of [STARTED + 10, null]) {
    const { events, target } = fake({ identity: () => identity })
    assert.equal(await target.signal(true), 'gone')
    target.close()
    assert.deepEqual(events, ['open 10', 'read 10', 'close 7'])
  }
  const throwing = fake({ identity: () => { throw new Error('unreadable') } })
  await assert.rejects(throwing.target.signal(true))
  throwing.target.close()
  assert.deepEqual(throwing.events, ['open 10', 'read 10', 'close 7'])
})

test('pidfd: ENOSYS or a seccomp EPERM falls back to verify-then-kill, for that whole target', async () => {
  for (const errno of [ENOSYS, EPERM]) {
    const { events, target } = fake({ open: -errno })
    assert.equal(await target.signal(false), 'sent')
    assert.equal(await target.signal(true), 'sent')
    target.close()
    assert.deepEqual(events, ['open 10', 'read 10', 'kill 10 SIGTERM', 'read 10', 'kill 10 SIGKILL'])

    const blockedSend = fake({ send: -errno })
    assert.equal(await blockedSend.target.signal(false), 'sent')
    blockedSend.target.close()
    assert.deepEqual(blockedSend.events, ['open 10', 'read 10', `send 7 ${SIGTERM}`, 'read 10', 'kill 10 SIGTERM', 'close 7'])
  }
  const changed = fake({ open: -ENOSYS, identity: () => STARTED + 10 })
  assert.equal(await changed.target.signal(true), 'gone')
  assert.deepEqual(changed.events, ['open 10', 'read 10'])
})

test('pidfd: other open failures never fall back to kill', async () => {
  const missing = fake({ open: -ESRCH })
  assert.equal(await missing.target.signal(true), 'gone')
  const exhausted = fake({ open: -EMFILE })
  assert.equal(await exhausted.target.signal(true), 'sent')
  assert.deepEqual([...missing.events, ...exhausted.events], ['open 10', 'open 10'])
})

test('pidfd: an unsignalable pid is never opened', async () => {
  const events: string[] = []
  const control = createProcessControl({ platform: 'linux', pidfd: { open: () => { events.push('open'); return 7 }, send: () => 0, close: () => {} } })
  for (const pid of [0, 1, -5, 1.5, Number.NaN]) assert.equal(await control.target(pid, STARTED).signal(true), 'gone')
  assert.equal(await control.target(10, Number.NaN).signal(true), 'gone')
  assert.deepEqual(events, [])
})

const REAL = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch) ? {} : { skip: 'needs Linux pidfd' }

interface Server { child: ChildProcess; pid: number; startedAt: number; exited: Promise<void> }

async function startServer(t: { after(fn: () => void): void }): Promise<Server> {
  const script = "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>console.log('up'));setInterval(()=>{},1<<30)"
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] })
  t.after(() => { child.kill('SIGKILL') })
  const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()) })
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.stdout!.once('data', () => resolve())
  })
  const listed = (await createPortInventory().list({ fresh: true })).entries.find(item => item.pid === child.pid)
  assert.ok(listed && listed.startedAt !== null)
  return { child, pid: child.pid!, startedAt: listed.startedAt, exited }
}

const noKill = () => { throw new Error('kill must not be used on the pidfd path') }

function openDescriptors(): number {
  return fs.readdirSync('/proc/self/fd').length
}

test('pidfd (real kernel): the default control signals through pidfd and leaves no descriptor behind', REAL, async t => {
  const server = await startServer(t)
  const calls: unknown[] = []
  const control = createProcessControl({ kill: (pid, signal) => { calls.push([pid, signal]) } })
  const before = openDescriptors()
  const target = control.target(server.pid, server.startedAt)
  assert.equal(await target.signal(false), 'sent')
  await server.exited
  target.close()
  assert.deepEqual(calls, [])
  // 子程序結束時 libuv 會一併收掉它的 pipe，所以只要求沒有變多。
  assert.ok(openDescriptors() <= before)
})

test('pidfd (real kernel): a process that exits after verification gets ESRCH and nothing else is touched', REAL, async t => {
  const victim = await startServer(t)
  const bystander = await startServer(t)
  const real = loadPidfdApi()
  assert.ok(real, 'koffi pidfd binding loads')
  const sent: number[] = []
  const control = createProcessControl({
    pidfd: { ...real, send: (fd, signal) => { const result = real.send(fd, signal); sent.push(result); return result } },
    readIdentity: async () => {
      victim.child.kill('SIGKILL')
      await victim.exited
      return victim.startedAt
    },
    kill: noKill,
  })
  const target = control.target(victim.pid, victim.startedAt)
  t.after(() => target.close())
  assert.equal(await target.signal(true), 'gone')
  assert.deepEqual(sent, [-ESRCH])
  assert.equal(bystander.child.exitCode, null)
  assert.equal(bystander.child.signalCode, null)
  assert.doesNotThrow(() => process.kill(bystander.pid, 0))
})

test('pidfd (real kernel): without pidfd the verify-then-kill path still ends the process', REAL, async t => {
  const server = await startServer(t)
  const target = createProcessControl({ pidfd: null }).target(server.pid, server.startedAt)
  assert.equal(await target.signal(true), 'sent')
  await server.exited
  assert.equal(server.child.signalCode, 'SIGKILL')
})
