import assert from 'node:assert/strict'
import test from 'node:test'
import { PluginLocalPortsController, type PluginLocalPortsContext } from '../electron/plugin-local-ports.ts'
import {
  PLUGIN_LOCAL_PORTS_TERMINATE_PER_WINDOW,
  TERMINATE_CANCEL_COOLDOWN_MS,
  TERMINATE_EXIT_POLL_MS,
  TERMINATE_EXIT_WAIT_MS,
  type TerminateAuditRecord,
  type TerminateConfirmRequest,
} from '../electron/plugin-local-ports-terminate.ts'
import { createLocalPortTokenSigner } from '../electron/plugin-local-ports-token.ts'
import { PortInventoryUnavailableError } from '../electron/port-inventory.ts'
import { createProcessControl, type ProcessControl } from '../electron/port-inventory-process-control.ts'
import { isProtectedProcessName, localPortProcessInfo, type PortInventoryEntry, type PortInventorySnapshot } from '#shared/types/local-ports.ts'

const START = 1_700_000_000_000

function entry(overrides: Partial<PortInventoryEntry>): PortInventoryEntry {
  return {
    port: 5173, bind: 'loopback', processName: 'node', pid: 4242, ownedByCurrentUser: true, via: null,
    startedAt: START, knownService: null, ipv4: true, ...overrides,
  }
}

interface Options { entries?: PortInventoryEntry[]; confirms?: boolean[]; context?: Partial<PluginLocalPortsContext> | null }

function setup(options: Options = {}) {
  let clock = START + 100_000
  let entries = options.entries ?? [entry({})]
  const confirms = [...options.confirms ?? []]
  const events: string[] = []
  const requests: TerminateConfirmRequest[] = []
  const audits: TerminateAuditRecord[] = []
  const signals: Array<{ pid: number; force: boolean }> = []
  const targets = { opened: 0, closed: 0 }
  const aliveAfterSignals = { graceful: false, force: false }
  let alive = true
  let fail = false
  let context: PluginLocalPortsContext | null = options.context === null
    ? null
    : { enabled: true, pluginsEnabled: true, list: true, openInBrowser: false, terminate: true, ...options.context }
  let onFresh: (() => void) | null = null
  let onConfirm: (() => void) | null = null
  const processControl: ProcessControl = {
    target: pid => (targets.opened += 1, {
      signal: async force => {
        events.push(force ? 'signal-force' : 'signal-graceful')
        signals.push({ pid, force })
        if (!(force ? aliveAfterSignals.force : aliveAfterSignals.graceful)) {
          alive = false
          entries = entries.filter(item => item.pid !== pid)
        }
        return 'sent'
      },
      close: () => { targets.closed += 1 },
    }),
    isAlive: () => alive,
  }
  const controller = new PluginLocalPortsController({
    getContext: id => id === 'plugin-a' || id === 'plugin-b' ? context : null,
    inventory: {
      list: async listOptions => {
        events.push(listOptions?.fresh === true ? 'capture-fresh' : 'capture-cached')
        if (listOptions?.fresh === true) onFresh?.()
        if (fail) throw new PortInventoryUnavailableError()
        return { entries, truncated: false, capturedAt: clock, platformSupport: 'stable' } satisfies PortInventorySnapshot
      },
    },
    ownPids: () => [999],
    ownPorts: () => [17373],
    openExternal: async () => {},
    terminate: {
      processControl,
      confirm: async request => {
        events.push(`confirm-${request.stage}`)
        onConfirm?.()
        requests.push(request)
        return confirms.shift() ?? true
      },
      audit: record => { audits.push(record) },
      sleep: async ms => { clock += ms },
    },
    signer: createLocalPortTokenSigner(Buffer.alloc(32, 1)),
    now: () => clock,
  })
  return {
    controller, events, requests, audits, signals, targets, aliveAfterSignals,
    advance: (ms: number) => { clock += ms },
    setEntries: (value: PortInventoryEntry[]) => { entries = value },
    setContext: (value: PluginLocalPortsContext | null) => { context = value },
    setFail: (value: boolean) => { fail = value },
    setOnFresh: (value: (() => void) | null) => { onFresh = value },
    setOnConfirm: (value: (() => void) | null) => { onConfirm = value },
    setConfirms: (value: boolean[]) => { confirms.splice(0, confirms.length, ...value) },
    resurrect: () => { alive = true },
  }
}

async function idOf(harness: ReturnType<typeof setup>, port: number, pluginId = 'plugin-a'): Promise<string> {
  const result = await harness.controller.list(pluginId)
  assert.equal(result.ok, true)
  if (!result.ok) throw new Error('unreachable')
  const found = result.value.entries.find(item => item.port === port)
  assert.ok(found, `entry ${port}`)
  return found.id
}

const terminate = (harness: ReturnType<typeof setup>, id: unknown, activated: unknown = true, pluginId = 'plugin-a') =>
  harness.controller.terminate(pluginId, id, activated)

test('a confirmed terminate signals once, waits, re-captures and reports terminated', async () => {
  const harness = setup()
  const id = await idOf(harness, 5173)
  assert.deepEqual(await terminate(harness, id), { ok: true, value: { result: 'terminated' } })
  assert.deepEqual(harness.signals, [{ pid: 4242, force: false }])
  assert.deepEqual(harness.requests, [{ stage: 'graceful', pluginId: 'plugin-a', port: 5173, processName: 'node', pid: 4242, executablePath: null }])
  assert.deepEqual(harness.audits, [{ pluginId: 'plugin-a', port: 5173, processName: 'node', result: 'terminated' }])
})

test('the revalidation capture is requested after the confirmation and the signal comes after it', async () => {
  const harness = setup()
  const id = await idOf(harness, 5173)
  harness.events.length = 0
  await terminate(harness, id)
  assert.deepEqual(harness.events, ['capture-cached', 'confirm-graceful', 'capture-fresh', 'signal-graceful', 'capture-fresh'])
})

test('both stages share one target, and every outcome after it is created closes it', async () => {
  const forced = setup()
  forced.aliveAfterSignals.graceful = true
  assert.deepEqual(await terminate(forced, await idOf(forced, 5173)), { ok: true, value: { result: 'terminated' } })
  assert.equal(forced.signals.length, 2)
  assert.deepEqual(forced.targets, { opened: 1, closed: 1 })

  const cancelled = setup({ confirms: [true, false] })
  cancelled.aliveAfterSignals.graceful = true
  assert.deepEqual(await terminate(cancelled, await idOf(cancelled, 5173)), { ok: true, value: { result: 'cancelled' } })
  assert.deepEqual(cancelled.targets, { opened: 1, closed: 1 })

  const failing = setup()
  failing.aliveAfterSignals.graceful = true
  const id = await idOf(failing, 5173)
  let captures = 0
  failing.setOnFresh(() => { captures += 1; if (captures === 2) failing.setFail(true) })
  assert.deepEqual(await terminate(failing, id), { ok: false, error: 'port_inventory_unavailable' })
  assert.deepEqual(failing.targets, { opened: 1, closed: 1 })
})

test('activation, gate and permission are checked before anything else', async () => {
  const harness = setup()
  const id = await idOf(harness, 5173)
  assert.deepEqual(await terminate(harness, id, false), { ok: false, error: 'denied' })
  assert.deepEqual(await terminate(harness, id, 'true'), { ok: false, error: 'denied' })
  harness.setContext({ enabled: true, pluginsEnabled: true, list: true, openInBrowser: false })
  assert.deepEqual(await terminate(harness, id), { ok: false, error: 'not_permitted' })
  harness.setContext({ enabled: false, pluginsEnabled: true, list: true, openInBrowser: false, terminate: true })
  assert.deepEqual(await terminate(harness, id), { ok: false, error: 'disabled' })
  harness.setContext(null)
  assert.deepEqual(await terminate(harness, id), { ok: false, error: 'disabled' })
  assert.deepEqual(harness.requests, [])
  assert.deepEqual(harness.audits.map(item => item.result), ['not_permitted', 'disabled', 'disabled'])
})

test('a controller without terminate options refuses with not_permitted', async () => {
  const controller = new PluginLocalPortsController({
    getContext: () => ({ enabled: true, pluginsEnabled: true, list: true, openInBrowser: false, terminate: true }),
    inventory: { list: async () => { throw new Error('unused') } },
    ownPids: () => [], ownPorts: () => [], openExternal: async () => {},
  })
  assert.deepEqual(await controller.terminate('plugin-a', 'x', true), { ok: false, error: 'not_permitted' })
})

test('malformed ids and ids from another plugin are rejected before any dialog', async () => {
  const harness = setup()
  const foreign = await idOf(harness, 5173, 'plugin-b')
  assert.deepEqual(await terminate(harness, foreign), { ok: false, error: 'entry_stale' })
  for (const bad of [undefined, 42, '', 'a.b.c', 'http://x']) assert.deepEqual(await terminate(harness, bad), { ok: false, error: 'invalid_request' }, String(bad))
  assert.deepEqual(harness.requests, [])
})

test('every protected rule returns process_protected without showing a dialog', async () => {
  const cases: Array<[string, PortInventoryEntry]> = [
    ['not owned', entry({ port: 22, pid: null, ownedByCurrentUser: false, startedAt: null, processName: null })],
    ['pid 1', entry({ port: 81, pid: 1 })],
    ['no startedAt', entry({ port: 82, pid: 82, startedAt: null })],
    ['via wsl', entry({ port: 83, pid: 83, via: 'wsl' })],
    ['via container', entry({ port: 84, pid: 84, via: 'container' })],
    ['known service', entry({ port: 85, pid: 85, knownService: 'airplay-receiver' })],
    ['own pid', entry({ port: 86, pid: 999 })],
    ['own port', entry({ port: 17373, pid: 87 })],
    ['null name', entry({ port: 88, pid: 88, processName: null })],
    ['protected name', entry({ port: 89, pid: 89, processName: 'sharingd' })],
    ['protected name with .exe', entry({ port: 90, pid: 90, processName: 'WslService.exe' })],
    ['qemu prefix', entry({ port: 91, pid: 91, processName: 'qemu-system-aarch64' })],
  ]
  for (let offset = 0; offset < cases.length; offset += 5) {
    const chunk = cases.slice(offset, offset + 5)
    const harness = setup({ entries: chunk.map(([, item]) => item) })
    const listed = await harness.controller.list('plugin-a')
    assert.equal(listed.ok, true)
    if (!listed.ok) return
    for (const [label, item] of chunk) {
      const token: string = listed.value.entries.find(candidate => candidate.port === item.port)!.id
      assert.deepEqual(await terminate(harness, token), { ok: false, error: 'process_protected' }, label)
    }
    assert.deepEqual(harness.requests, [])
    assert.deepEqual(harness.signals, [])
  }
})

test('the protected registry is case-insensitive, ignores .exe and matches prefixes only at the start', () => {
  for (const name of ['wslrelay.exe', 'WSLHOST.EXE', 'wslservice.exe', 'vmmem', 'vmmemWSL', 'ControlCenter', 'rapportd', 'sharingd',
    'com.docker.backend', 'com.docker.backend.exe', 'com.docker.vpnkit', 'Docker Desktop', 'Docker Desktop.exe', 'OrbStack', 'limactl', 'rootlesskit', 'rootlessport', 'docker-proxy', 'slirp4netns', 'pasta', 'pasta.avx2', 'gvproxy', 'vpnkit', 'conmon', 'containerd', 'OrbStack Helper', 'systemd', 'qemu-system-x86_64']) {
    assert.equal(isProtectedProcessName(name), true, name)
  }
  for (const name of ['node', 'python', 'my-qemu-system-x', 'vmmem2', 'sharingd2', 'docker']) assert.equal(isProtectedProcessName(name), false, name)
  assert.deepEqual(localPortProcessInfo('Docker Desktop.exe', 80), { via: 'container', knownService: null })
})

test('the ssh that forwards Lima ports cannot be ended, a tunnel the user opened can', async () => {
  for (const [title, expected] of [
    ['ssh: /Users/me/.colima/_lima/colima/ssh.sock [mux]', { ok: false, error: 'process_protected' }],
    ['ssh: /Users/me/.ssh/cm-host [mux]', { ok: true, value: { result: 'terminated' } }],
    ['ssh', { ok: true, value: { result: 'terminated' } }],
  ] as const) {
    const harness = setup({ entries: [entry({ processName: 'ssh', ...localPortProcessInfo('ssh', 5173, title) })] })
    assert.deepEqual(await terminate(harness, await idOf(harness, 5173)), expected, title)
    assert.equal(harness.signals.length, expected.ok ? 1 : 0, title)
  }
})

test('a stale claim after pid reuse (different startedAt) is entry_stale and never signals', async () => {
  const harness = setup()
  const id = await idOf(harness, 5173)
  harness.setEntries([entry({ startedAt: START + 5_000 })])
  assert.deepEqual(await terminate(harness, id), { ok: false, error: 'entry_stale' })
  assert.deepEqual(harness.signals, [])
})

test('pid reuse while the dialog is open is caught by the capture taken after the confirmation', async () => {
  const harness = setup()
  const id = await idOf(harness, 5173)
  harness.setOnFresh(() => harness.setEntries([entry({ startedAt: START + 9_000 })]))
  assert.deepEqual(await terminate(harness, id), { ok: false, error: 'entry_stale' })
  assert.deepEqual(harness.signals, [])
})

test('a process that vanished while the dialog was open is reported as gone, a different owner of the port as entry_stale', async () => {
  const harness = setup()
  const id = await idOf(harness, 5173)
  harness.setOnFresh(() => harness.setEntries([]))
  assert.deepEqual(await terminate(harness, id), { ok: true, value: { result: 'gone' } })
  harness.advance(6_000)
  const second = setup()
  const secondId = await idOf(second, 5173)
  second.setOnFresh(() => second.setEntries([entry({ pid: 7777 })]))
  assert.deepEqual(await terminate(second, secondId), { ok: false, error: 'entry_stale' })
  assert.deepEqual([...harness.signals, ...second.signals], [])
})

test('an unavailable inventory never signals', async () => {
  const harness = setup()
  const id = await idOf(harness, 5173)
  harness.setOnFresh(() => harness.setFail(true))
  assert.deepEqual(await terminate(harness, id), { ok: false, error: 'port_inventory_unavailable' })
  assert.deepEqual(harness.signals, [])
  harness.setFail(true)
  assert.deepEqual(await terminate(harness, id), { ok: false, error: 'port_inventory_unavailable' })
})

test('cancelling is reported, counted, and three cancels lock the plugin out for exactly ten minutes without a dialog', async () => {
  const harness = setup({ confirms: [false, false, false] })
  const id = await idOf(harness, 5173)
  for (let index = 0; index < 3; index += 1) assert.deepEqual(await terminate(harness, id), { ok: true, value: { result: 'cancelled' } })
  assert.deepEqual(harness.signals, [])
  const dialogs = harness.requests.length
  assert.deepEqual(await terminate(harness, id), { ok: false, error: 'denied' })
  harness.advance(TERMINATE_CANCEL_COOLDOWN_MS - 1)
  assert.deepEqual(await terminate(harness, id), { ok: false, error: 'denied' })
  assert.equal(harness.requests.length, dialogs)
  harness.advance(1)
  harness.setConfirms([true])
  assert.deepEqual(await terminate(harness, await idOf(harness, 5173)), { ok: true, value: { result: 'terminated' } })
})

test('after the cooldown expires the cancel counter starts from zero again', async () => {
  const harness = setup({ confirms: [false, false, false] })
  const id = await idOf(harness, 5173)
  for (let index = 0; index < 3; index += 1) await terminate(harness, id)
  harness.advance(TERMINATE_CANCEL_COOLDOWN_MS)
  harness.setConfirms([false, false])
  assert.deepEqual(await terminate(harness, await idOf(harness, 5173)), { ok: true, value: { result: 'cancelled' } })
  assert.deepEqual(await terminate(harness, await idOf(harness, 5173)), { ok: true, value: { result: 'cancelled' } })
  harness.setConfirms([true])
  assert.deepEqual(await terminate(harness, await idOf(harness, 5173)), { ok: true, value: { result: 'terminated' } })
})

test('one confirmation resets the cancel counter', async () => {
  const harness = setup({ confirms: [false, false, true, false, false] })
  harness.setEntries([entry({}), entry({ port: 5174, pid: 4243 }), entry({ port: 5175, pid: 4244 })])
  const results: string[] = []
  for (const port of [5173, 5173, 5174]) {
    const outcome = await terminate(harness, await idOf(harness, port))
    results.push(outcome.ok ? outcome.value.result : outcome.error)
    harness.advance(6_000)
  }
  harness.setEntries([entry({}), entry({ port: 5175, pid: 4244 })])
  for (let index = 0; index < 2; index += 1) {
    const outcome = await terminate(harness, await idOf(harness, 5175))
    results.push(outcome.ok ? outcome.value.result : outcome.error)
    harness.advance(6_000)
  }
  harness.setConfirms([false])
  const sixth = await terminate(harness, await idOf(harness, 5175))
  results.push(sixth.ok ? sixth.value.result : sixth.error)
  assert.deepEqual(results, ['cancelled', 'cancelled', 'terminated', 'cancelled', 'cancelled', 'cancelled'])
  assert.equal(harness.requests.length, 6)
})

test('the eleventh call inside 60 seconds is rate_limited and the window slides', async () => {
  const harness = setup({ confirms: Array.from({ length: 10 }, () => false) })
  harness.setEntries([entry({ port: 22, pid: null, ownedByCurrentUser: false, startedAt: null })])
  const foreignId = (await harness.controller.list('plugin-a') as { ok: true; value: { entries: Array<{ id: string }> } }).value.entries[0]!.id
  for (let index = 0; index < PLUGIN_LOCAL_PORTS_TERMINATE_PER_WINDOW; index += 1) {
    assert.deepEqual(await terminate(harness, foreignId), { ok: false, error: 'process_protected' })
  }
  assert.deepEqual(await terminate(harness, foreignId), { ok: false, error: 'rate_limited' })
  harness.advance(60_001)
  const renewed = (await harness.controller.list('plugin-a') as { ok: true; value: { entries: Array<{ id: string }> } }).value.entries[0]!.id
  assert.deepEqual(await terminate(harness, renewed), { ok: false, error: 'process_protected' })
})

test('a pending dialog blocks a concurrent call from the same plugin', async () => {
  const { promise: gate, resolve: release } = Promise.withResolvers<boolean>()
  const controller = new PluginLocalPortsController({
    getContext: () => ({ enabled: true, pluginsEnabled: true, list: true, openInBrowser: false, terminate: true }),
    inventory: { list: async () => ({ entries: [entry({})], truncated: false, capturedAt: START, platformSupport: 'stable' }) },
    ownPids: () => [], ownPorts: () => [], openExternal: async () => {},
    terminate: { processControl: { target: () => ({ signal: async () => 'sent', close() {} }), isAlive: () => false }, confirm: () => gate, sleep: async () => {} },
    signer: createLocalPortTokenSigner(Buffer.alloc(32, 2)),
    now: () => START + 1,
  })
  const listed = await controller.list('plugin-a')
  assert.equal(listed.ok, true)
  if (!listed.ok) return
  const token = listed.value.entries[0]!.id
  const first = controller.terminate('plugin-a', token, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await controller.terminate('plugin-a', token, true), { ok: false, error: 'rate_limited' })
  release(true)
  assert.equal((await first).ok, true)
  assert.equal((await controller.terminate('plugin-a', token, true)).ok, true)
})

test('a graceful signal that does not end the process leads to a second force dialog, then SIGKILL-style force', async () => {
  const harness = setup()
  harness.aliveAfterSignals.graceful = true
  const id = await idOf(harness, 5173)
  harness.events.length = 0
  assert.deepEqual(await terminate(harness, id), { ok: true, value: { result: 'terminated' } })
  assert.deepEqual(harness.requests.map(item => item.stage), ['graceful', 'force'])
  assert.deepEqual(harness.signals, [{ pid: 4242, force: false }, { pid: 4242, force: true }])
  assert.deepEqual(harness.events, [
    'capture-cached', 'confirm-graceful', 'capture-fresh', 'signal-graceful',
    'capture-fresh', 'confirm-force', 'capture-fresh', 'signal-force', 'capture-fresh',
  ])
})

test('cancelling the force dialog is cancelled, counts toward the lock, and sends no second signal', async () => {
  const harness = setup({ confirms: [true, false] })
  harness.aliveAfterSignals.graceful = true
  const id = await idOf(harness, 5173)
  assert.deepEqual(await terminate(harness, id), { ok: true, value: { result: 'cancelled' } })
  assert.deepEqual(harness.signals, [{ pid: 4242, force: false }])
  harness.setConfirms([false, false])
  harness.resurrect()
  assert.deepEqual(await terminate(harness, await idOf(harness, 5173)), { ok: true, value: { result: 'cancelled' } })
  harness.advance(6_000)
  assert.deepEqual(await terminate(harness, await idOf(harness, 5173)), { ok: true, value: { result: 'cancelled' } })
  assert.deepEqual(await terminate(harness, await idOf(harness, 5173)), { ok: false, error: 'denied' })
})

test('the force stage revalidates again and a changed process is entry_stale', async () => {
  const harness = setup()
  harness.aliveAfterSignals.graceful = true
  const id = await idOf(harness, 5173)
  let captures = 0
  harness.setOnFresh(() => { captures += 1; if (captures === 3) harness.setEntries([entry({ startedAt: START + 1 })]) })
  assert.deepEqual(await terminate(harness, id), { ok: false, error: 'entry_stale' })
  assert.deepEqual(harness.signals, [{ pid: 4242, force: false }])
})

test('the force dialog is never shown for an entry that is gone: the exact (pid, port, startedAt) is re-checked first', async () => {
  const harness = setup()
  harness.aliveAfterSignals.graceful = true
  const id = await idOf(harness, 5173)
  let captures = 0
  harness.setOnFresh(() => { captures += 1; if (captures === 2) harness.setEntries([]) })
  assert.deepEqual(await terminate(harness, id), { ok: true, value: { result: 'terminated' } })
  assert.deepEqual(harness.requests.map(item => item.stage), ['graceful'])
  assert.deepEqual(harness.signals, [{ pid: 4242, force: false }])

  const reused = setup()
  reused.aliveAfterSignals.graceful = true
  const reusedId = await idOf(reused, 5173)
  let reusedCaptures = 0
  reused.setOnFresh(() => { reusedCaptures += 1; if (reusedCaptures === 2) reused.setEntries([entry({ startedAt: START + 5 })]) })
  assert.deepEqual(await terminate(reused, reusedId), { ok: true, value: { result: 'still_listening' } })
  assert.deepEqual(reused.requests.map(item => item.stage), ['graceful'])
})

test('a failed final capture does not undo an observed exit: terminated when the process is gone, still_listening when it is not', async () => {
  const harness = setup()
  const id = await idOf(harness, 5173)
  let captures = 0
  harness.setOnFresh(() => { captures += 1; if (captures === 2) harness.setFail(true) })
  assert.deepEqual(await terminate(harness, id), { ok: true, value: { result: 'terminated' } })

  const survivor = setup()
  survivor.aliveAfterSignals.graceful = true
  survivor.aliveAfterSignals.force = true
  const survivorId = await idOf(survivor, 5173)
  let survivorCaptures = 0
  survivor.setOnFresh(() => { survivorCaptures += 1; if (survivorCaptures === 4) survivor.setFail(true) })
  assert.deepEqual(await terminate(survivor, survivorId), { ok: true, value: { result: 'still_listening' } })
})

test('the confirmation dialog request carries the host-known executable path and never the plugin', async () => {
  const harness = setup({ entries: [entry({ executablePath: '/usr/local/bin/node' })] })
  const id = await idOf(harness, 5173)
  await terminate(harness, id)
  assert.equal(harness.requests[0]?.executablePath, '/usr/local/bin/node')
  const listed = await harness.controller.list('plugin-a')
  assert.ok(listed.ok && listed.value.entries.every(item => !('executablePath' in item) && !JSON.stringify(item).includes('/usr/local/bin')))
})

test('a process that survives both signals is still_listening after at most 30 polls per stage', async () => {
  const harness = setup()
  harness.aliveAfterSignals.graceful = true
  harness.aliveAfterSignals.force = true
  const id = await idOf(harness, 5173)
  assert.equal(TERMINATE_EXIT_WAIT_MS / TERMINATE_EXIT_POLL_MS, 30)
  const before = harness.events.length
  assert.deepEqual(await terminate(harness, id), { ok: true, value: { result: 'still_listening' } })
  assert.equal(harness.events.slice(before).filter(name => name.startsWith('signal')).length, 2)
})

test('another listener on the same port after the process exits is still_listening', async () => {
  const harness = setup()
  const id = await idOf(harness, 5173)
  let captures = 0
  harness.setOnFresh(() => { captures += 1; if (captures === 2) harness.setEntries([entry({ pid: 5000, startedAt: START + 1 })]) })
  assert.deepEqual(await terminate(harness, id), { ok: true, value: { result: 'still_listening' } })
})

test('disabling the plugin while a dialog is open stops the operation and clears its state', async () => {
  const harness = setup({ confirms: [false, false, false] })
  const id = await idOf(harness, 5173)
  for (let index = 0; index < 3; index += 1) await terminate(harness, id)
  assert.deepEqual(await terminate(harness, id), { ok: false, error: 'denied' })
  harness.setContext({ enabled: false, pluginsEnabled: true, list: true, openInBrowser: false, terminate: true })
  assert.deepEqual(await terminate(harness, id), { ok: false, error: 'disabled' })
  harness.setContext({ enabled: true, pluginsEnabled: true, list: true, openInBrowser: false, terminate: true })
  harness.setConfirms([true])
  assert.deepEqual(await terminate(harness, await idOf(harness, 5173)), { ok: true, value: { result: 'terminated' } })

  const second = setup()
  second.controller.clearPlugin('plugin-a')
  const secondId = await idOf(second, 5173)
  second.setOnConfirm(() => second.setContext({ enabled: false, pluginsEnabled: true, list: true, openInBrowser: false, terminate: true }))
  assert.deepEqual(await terminate(second, secondId), { ok: false, error: 'disabled' })
  assert.deepEqual(second.signals, [])
})

test('a dialog that throws is host_unavailable and does not count as a cancel', async () => {
  const controller = new PluginLocalPortsController({
    getContext: () => ({ enabled: true, pluginsEnabled: true, list: true, openInBrowser: false, terminate: true }),
    inventory: { list: async () => ({ entries: [entry({})], truncated: false, capturedAt: START, platformSupport: 'stable' }) },
    ownPids: () => [], ownPorts: () => [], openExternal: async () => {},
    terminate: { processControl: { target: () => ({ signal: async () => 'sent' as const, close() {} }), isAlive: () => false }, confirm: async () => { throw new Error('no window') } },
    now: () => START + 1,
  })
  const listed = await controller.list('plugin-a')
  if (!listed.ok) throw new Error('unreachable')
  const token = listed.value.entries[0]!.id
  for (let index = 0; index < 4; index += 1) assert.deepEqual(await controller.terminate('plugin-a', token, true), { ok: false, error: 'host_unavailable' })
})

test('audit records carry only plugin id, port, name and result and never throw into the caller', async () => {
  const harness = setup()
  const id = await idOf(harness, 5173)
  await terminate(harness, id)
  await terminate(harness, 'bad-token')
  await terminate(harness, id, false)
  assert.deepEqual(harness.audits.map(item => Object.keys(item).sort()), [['pluginId', 'port', 'processName', 'result'], ['pluginId', 'port', 'processName', 'result']])
  assert.deepEqual(harness.audits[1], { pluginId: 'plugin-a', port: null, processName: null, result: 'invalid_request' })
})

test('process control (Windows): one fixed PowerShell command, pid and start time only through the environment, a mismatch is gone', async () => {
  const runs: Array<{ file: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = []
  let exitCode = 0
  const windows = createProcessControl({ platform: 'win32', systemRoot: 'C:\\Windows', runPowerShell: async (file, args, env) => { runs.push({ file, args, env }); return exitCode } })
  assert.equal(await windows.target(4242, 1_700_000_000_123).signal(false), 'sent')
  assert.equal(await windows.target(4242, 1_700_000_000_123).signal(true), 'sent')
  exitCode = 3
  assert.equal(await windows.target(4242, 1_700_000_000_123).signal(true), 'gone')
  assert.equal(runs[0]!.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.deepEqual(runs.map(run => run.args), [runs[0]!.args, runs[0]!.args, runs[0]!.args])
  assert.deepEqual(runs[0]!.args.slice(0, 4), ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command'])
  assert.ok(!/4242|1700000000123/.test(runs[0]!.args.join(' ')))
  assert.deepEqual(runs.map(run => [run.env.AGENT_PETS_SIGNAL_PID, run.env.AGENT_PETS_SIGNAL_STARTED, run.env.AGENT_PETS_SIGNAL_FORCE]), [
    ['4242', '1700000000123', '0'], ['4242', '1700000000123', '1'], ['4242', '1700000000123', '1'],
  ])
  const hostile = createProcessControl({ platform: 'win32', systemRoot: 'C:\\x" & calc & "', runPowerShell: async file => { runs.push({ file, args: [], env: {} }); return 0 } })
  await hostile.target(7, 1).signal(false)
  assert.equal(runs.at(-1)?.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
})

test('process control (POSIX): the start time is re-read right before the signal, and a different or unreadable identity sends nothing', async () => {
  const calls: Array<[number, unknown]> = []
  let identity: number | null = 1_700_000_000_000
  const posix = createProcessControl({ platform: 'linux', pidfd: null, readIdentity: async () => identity, kill: (pid, signal) => { calls.push([pid, signal]) } })
  assert.equal(await posix.target(10, 1_700_000_000_000).signal(false), 'sent')
  assert.equal(await posix.target(10, 1_700_000_000_000).signal(true), 'sent')
  assert.deepEqual(calls, [[10, 'SIGTERM'], [10, 'SIGKILL']])
  identity = 1_700_000_000_010
  assert.equal(await posix.target(10, 1_700_000_000_000).signal(true), 'gone')
  identity = null
  assert.equal(await posix.target(10, 1_700_000_000_000).signal(true), 'gone')
  assert.equal(calls.length, 2)
  for (const pid of [0, 1, -5, 1.5, Number.NaN]) assert.equal(await posix.target(pid, 1_700_000_000_000).signal(true), 'gone')
  assert.equal(await posix.target(10, Number.NaN).signal(true), 'gone')
  assert.equal(calls.length, 2)
  const missing = createProcessControl({ platform: 'linux', kill: () => { throw Object.assign(new Error('x'), { code: 'ESRCH' }) } })
  assert.equal(missing.isAlive(10), false)
  const denied = createProcessControl({ platform: 'linux', kill: () => { throw Object.assign(new Error('x'), { code: 'EPERM' }) } })
  assert.equal(denied.isAlive(10), true)
  assert.equal(createProcessControl({ platform: 'linux', kill: () => {} }).isAlive(1), false)
})

test('replacing the plugin while its dialog is open ends the operation and every token it was given', async () => {
  const harness = setup()
  const id = await idOf(harness, 5173)
  harness.setOnConfirm(() => harness.controller.clearPlugin('plugin-a'))
  assert.deepEqual(await terminate(harness, id), { ok: false, error: 'disabled' })
  assert.deepEqual(harness.signals, [])
  harness.setOnConfirm(null)
  assert.deepEqual(await terminate(harness, id), { ok: false, error: 'entry_stale' })
  assert.deepEqual(await terminate(harness, await idOf(harness, 5173)), { ok: true, value: { result: 'terminated' } })
})
