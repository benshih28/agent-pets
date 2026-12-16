import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PluginLocalPortsController } from '../electron/plugin-local-ports.ts'
import { createPortInventory } from '../electron/port-inventory.ts'
import { createProcessControl } from '../electron/port-inventory-process-control.ts'

const SUPPORTED: ReadonlySet<string> = new Set(['darwin', 'linux', 'win32'])
const PLUGIN = 'live-plugin'

const SIMPLE_SERVER = `
const server = require('node:net').createServer(() => {})
server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port })))
setInterval(() => {}, 1 << 30)
`

// 父程序建立 listening socket 後把 handle 傳給子程序，兩個程序同時持有同一個 socket（等同 cluster）。
const SHARED_HANDLE_SERVER = `
const net = require('node:net')
if (process.argv[2] === 'worker') {
  process.on('message', (message, handle) => {
    if (message === 'handle') { handle.on('connection', () => {}); process.send('ready') }
  })
  setInterval(() => {}, 1 << 30)
} else {
  const server = net.createServer(() => {})
  server.listen(0, '127.0.0.1', () => {
    const worker = require('node:child_process').fork(__filename, ['worker'])
    worker.on('message', message => {
      if (message === 'ready') console.log(JSON.stringify({ port: server.address().port, worker: worker.pid }))
    })
    worker.send('handle', server)
  })
  setInterval(() => {}, 1 << 30)
}
`

interface Started { child: ChildProcess; port: number; worker?: number; exited: Promise<void> }

function start(script: string, directory: string): Promise<Started> {
  const file = path.join(directory, `server-${Math.random().toString(36).slice(2)}.cjs`)
  fs.writeFileSync(file, script)
  const child = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'ignore'] })
  const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()) })
  return new Promise((resolve, reject) => {
    let buffered = ''
    child.once('error', reject)
    child.once('exit', () => reject(new Error('server exited before listening')))
    child.stdout!.on('data', chunk => {
      buffered += String(chunk)
      const line = buffered.split('\n').find(text => text.startsWith('{'))
      if (!line) return
      const parsed = JSON.parse(line) as { port: number; worker?: number }
      resolve({ child, port: parsed.port, worker: parsed.worker, exited })
    })
  })
}

function harness(allowedPids: () => number[]) {
  const confirmed: number[] = []
  const controller = new PluginLocalPortsController({
    getContext: () => ({ enabled: true, pluginsEnabled: true, list: true, openInBrowser: false, terminate: true }),
    inventory: createPortInventory(),
    ownPids: () => [process.pid, process.ppid],
    ownPorts: () => [],
    openExternal: async () => {},
    terminate: {
      processControl: createProcessControl(),
      // 只有測試自己啟動的程序可以被確認；任何其他 pid 都拒絕，避免測試誤殺。
      confirm: async request => {
        if (!allowedPids().includes(request.pid)) return false
        confirmed.push(request.pid)
        return true
      },
    },
  })
  return { controller, confirmed }
}

async function idForPid(controller: PluginLocalPortsController, pid: number, port: number): Promise<string> {
  const listed = await controller.list(PLUGIN)
  assert.equal(listed.ok, true)
  if (!listed.ok) throw new Error('unreachable')
  const found = listed.value.entries.find(item => item.pid === pid && item.port === port)
  assert.ok(found, `entry for pid ${pid} port ${port}`)
  return found.id
}

function killQuietly(pid: number | undefined): void {
  if (pid === undefined) return
  try { process.kill(pid, 'SIGKILL') } catch {}
}

test('terminate ends exactly the spawned server and reports terminated', { skip: !SUPPORTED.has(process.platform), timeout: 90_000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pets-terminate-live-'))
  const server = await start(SIMPLE_SERVER, directory)
  t.after(() => {
    killQuietly(server.child.pid)
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const { controller, confirmed } = harness(() => [server.child.pid!])
  const id = await idForPid(controller, server.child.pid!, server.port)
  assert.deepEqual(await controller.terminate(PLUGIN, id, true), { ok: true, value: { result: 'terminated' } })
  await server.exited
  assert.ok(confirmed.length >= 1 && confirmed.every(pid => pid === server.child.pid))
  assert.equal(createProcessControl().isAlive(server.child.pid!), false)
})

test('terminate reports still_listening when another process keeps the shared listening socket open (terminated on Windows)', { skip: !SUPPORTED.has(process.platform), timeout: 90_000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pets-terminate-live-'))
  const server = await start(SHARED_HANDLE_SERVER, directory)
  t.after(() => {
    killQuietly(server.worker)
    killQuietly(server.child.pid)
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const { controller, confirmed } = harness(() => [server.child.pid!])
  const id = await idForPid(controller, server.child.pid!, server.port)
  // Windows 的 listening socket 隨建立它的程序一起關閉，即使另一個程序持有複製的 handle；POSIX 上 fd 由子程序持有，port 仍在監聽。
  const expected = process.platform === 'win32' ? 'terminated' : 'still_listening'
  assert.deepEqual(await controller.terminate(PLUGIN, id, true), { ok: true, value: { result: expected } })
  await server.exited
  assert.ok(confirmed.every(pid => pid === server.child.pid))
  if (process.platform !== 'win32') assert.equal(createProcessControl().isAlive(server.worker!), true)
})

test('terminate on a token whose process already exited is gone and signals nothing', { skip: !SUPPORTED.has(process.platform), timeout: 90_000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pets-terminate-live-'))
  const server = await start(SIMPLE_SERVER, directory)
  t.after(() => {
    killQuietly(server.child.pid)
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const { controller } = harness(() => [server.child.pid!])
  const id = await idForPid(controller, server.child.pid!, server.port)
  server.child.kill('SIGKILL')
  await server.exited
  assert.deepEqual(await controller.terminate(PLUGIN, id, true), { ok: true, value: { result: 'gone' } })
})

test('process control signals only the process whose start time matches, and the start time is stable between reads', { skip: !SUPPORTED.has(process.platform), timeout: 90_000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pets-terminate-live-'))
  const server = await start(SIMPLE_SERVER, directory)
  t.after(() => {
    killQuietly(server.child.pid)
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const pid = server.child.pid!
  const read = async () => (await createPortInventory().list({ fresh: true })).entries.find(item => item.pid === pid && item.port === server.port)
  const first = await read()
  assert.ok(first && first.startedAt !== null, 'the spawned server has a start time')
  assert.equal((await read())?.startedAt, first.startedAt)
  if (process.platform === 'linux') assert.equal(first.startedAt % 10, 0, 'Linux start times come from /proc ticks, not whole seconds')
  const control = createProcessControl()
  assert.equal(await control.signal(pid, first.startedAt + 1000, true), 'gone')
  assert.equal(control.isAlive(pid), true)
  assert.equal(await control.signal(pid, first.startedAt, true), 'sent')
  await server.exited
  assert.equal(control.isAlive(pid), false)
})
