import assert from 'node:assert/strict'
import test from 'node:test'
import {
  PLUGIN_LOCAL_PORTS_LIST_PER_WINDOW,
  PLUGIN_LOCAL_PORTS_OPEN_PER_WINDOW,
  PluginLocalPortsController,
  type PluginLocalPortsContext,
} from '../electron/plugin-local-ports.ts'
import { PORT_INVENTORY_CACHE_TTL_MS, PortInventoryUnavailableError } from '../electron/port-inventory.ts'
import { createLocalPortTokenSigner } from '../electron/plugin-local-ports-token.ts'
import type { PortInventoryEntry, PortInventorySnapshot } from '#shared/types/local-ports.ts'

const START = 1_700_000_000_000

function entry(overrides: Partial<PortInventoryEntry>): PortInventoryEntry {
  return {
    port: 5173, bind: 'loopback', processName: 'node', pid: 4242, ownedByCurrentUser: true, via: null,
    startedAt: START, knownService: null, ipv4: true, ...overrides,
  }
}

const ENTRIES: PortInventoryEntry[] = [
  entry({}),
  entry({ port: 22, bind: 'all', processName: null, pid: null, ownedByCurrentUser: false, startedAt: null }),
  entry({ port: 6000, bind: 'other', pid: 6001 }),
  entry({ port: 6100, bind: 'all', pid: 6101, ipv4: false }),
  entry({ port: 5000, bind: 'all', processName: 'ControlCenter', pid: 100, knownService: 'airplay-receiver' }),
  entry({ port: 7000, pid: 7001, bind: 'loopback' }),
  entry({ port: 17373, pid: 8001 }),
  entry({ port: 8080, pid: 999 }),
  entry({ port: 9000, bind: 'loopback', pid: 9001, ipv4: false, via: 'wsl', processName: 'wslrelay.exe' }),
]

function setup(options: { context?: Partial<PluginLocalPortsContext> | null; failInventory?: boolean; entries?: PortInventoryEntry[]; openError?: boolean } = {}) {
  let clock = START + 100_000
  let entries = options.entries ?? ENTRIES
  let context: PluginLocalPortsContext | null = options.context === null
    ? null
    : { enabled: true, pluginsEnabled: true, list: true, openInBrowser: true, ...options.context }
  const opened: string[] = []
  let inventoryCalls = 0
  let fail = options.failInventory === true
  const controller = new PluginLocalPortsController({
    getContext: id => id === 'plugin-a' || id === 'plugin-b' ? context : null,
    inventory: {
      list: async () => {
        inventoryCalls += 1
        if (fail) throw new PortInventoryUnavailableError()
        const snapshot: PortInventorySnapshot = { entries, truncated: false, capturedAt: clock, platformSupport: 'stable' }
        return snapshot
      },
    },
    ownPids: () => [999],
    ownPorts: () => [17373],
    openExternal: async url => {
      if (options.openError) throw new Error('nope')
      opened.push(url)
    },
    signer: createLocalPortTokenSigner(Buffer.alloc(32, 1)),
    now: () => clock,
  })
  return {
    controller, opened,
    inventoryCalls: () => inventoryCalls,
    advance: (ms: number) => { clock += ms },
    setContext: (value: PluginLocalPortsContext | null) => { context = value },
    setEntries: (value: PortInventoryEntry[]) => { entries = value },
    setFail: (value: boolean) => { fail = value },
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

test('list maps entries to the plugin shape without host-only fields and keeps nulls for foreign processes', async () => {
  const harness = setup()
  const result = await harness.controller.list('plugin-a')
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(Object.keys(result.value).sort(), ['capturedAt', 'entries', 'platformSupport', 'truncated'])
  for (const item of result.value.entries) {
    assert.deepEqual(Object.keys(item).sort(), ['bind', 'id', 'knownService', 'ownedByCurrentUser', 'pid', 'port', 'processName', 'startedAt', 'via'])
    assert.equal(typeof item.id, 'string')
  }
  const foreign = result.value.entries.find(item => item.port === 22)
  assert.deepEqual([foreign?.pid, foreign?.processName, foreign?.startedAt, foreign?.ownedByCurrentUser], [null, null, null, false])
  assert.equal(result.value.entries.find(item => item.port === 9000)?.via, 'wsl')
  assert.equal(JSON.stringify(result).includes('ipv4'), false)
})

test('list limit is the window divided by the cache lifetime: the 12th call passes and the 13th is rate limited', async () => {
  assert.equal(PLUGIN_LOCAL_PORTS_LIST_PER_WINDOW, 60_000 / PORT_INVENTORY_CACHE_TTL_MS)
  assert.equal(PLUGIN_LOCAL_PORTS_LIST_PER_WINDOW, 12)
  const harness = setup()
  for (let index = 0; index < 12; index += 1) assert.equal((await harness.controller.list('plugin-a')).ok, true, `call ${index + 1}`)
  assert.deepEqual(await harness.controller.list('plugin-a'), { ok: false, error: 'rate_limited' })
  assert.equal((await harness.controller.list('plugin-b')).ok, true, 'limits are per plugin')
  harness.advance(60_000)
  assert.equal((await harness.controller.list('plugin-a')).ok, true, 'window slides')
})

test('list refuses disabled plugins, missing permission and inventory failures', async () => {
  const missing = setup({ context: { list: false } })
  assert.deepEqual(await missing.controller.list('plugin-a'), { ok: false, error: 'not_permitted' })
  assert.equal(missing.inventoryCalls(), 0)
  for (const context of [{ enabled: false }, { pluginsEnabled: false }, null] as const) {
    const harness = setup({ context })
    assert.deepEqual(await harness.controller.list('plugin-a'), { ok: false, error: 'disabled' })
    assert.equal(harness.inventoryCalls(), 0)
  }
  assert.deepEqual(await setup().controller.list('unknown-plugin'), { ok: false, error: 'disabled' })
  assert.deepEqual(await setup({ failInventory: true }).controller.list('plugin-a'), { ok: false, error: 'port_inventory_unavailable' })
})

test('disabling a plugin resets its rate limit window', async () => {
  const harness = setup()
  for (let index = 0; index < 12; index += 1) await harness.controller.list('plugin-a')
  assert.equal((await harness.controller.list('plugin-a')).ok, false)
  const context = { enabled: true, pluginsEnabled: true, list: true, openInBrowser: true }
  harness.setContext({ ...context, enabled: false })
  assert.deepEqual(await harness.controller.list('plugin-a'), { ok: false, error: 'disabled' })
  harness.setContext(context)
  assert.equal((await harness.controller.list('plugin-a')).ok, true)
  for (let index = 0; index < 12; index += 1) await harness.controller.list('plugin-a')
  harness.controller.clearPlugin('plugin-a')
  assert.equal((await harness.controller.list('plugin-a')).ok, true)
})

test('openInBrowser builds the URL on the host from the IPv4 or IPv6 socket family', async () => {
  const harness = setup()
  assert.deepEqual(await harness.controller.openInBrowser('plugin-a', await idOf(harness, 5173), true), { ok: true, value: { opened: true } })
  assert.deepEqual(await harness.controller.openInBrowser('plugin-a', await idOf(harness, 6100), true), { ok: true, value: { opened: true } })
  assert.deepEqual(harness.opened, ['http://127.0.0.1:5173/', 'http://[::1]:6100/'])
})

test('openInBrowser requires a trusted activation, a grant, and an enabled plugin', async () => {
  const harness = setup()
  const id = await idOf(harness, 5173)
  for (const activation of [false, undefined, null, 1, 'true']) {
    assert.deepEqual(await harness.controller.openInBrowser('plugin-a', id, activation), { ok: false, error: 'denied' })
  }
  assert.equal(harness.opened.length, 0)
  const listOnly = setup({ context: { openInBrowser: false } })
  assert.deepEqual(await listOnly.controller.openInBrowser('plugin-a', await idOf(listOnly, 5173), true), { ok: false, error: 'not_permitted' })
  const disabled = setup({ context: { enabled: false } })
  assert.deepEqual(await disabled.controller.openInBrowser('plugin-a', id, true), { ok: false, error: 'disabled' })
  const globalOff = setup({ context: { pluginsEnabled: false } })
  assert.deepEqual(await globalOff.controller.openInBrowser('plugin-a', id, true), { ok: false, error: 'disabled' })
})

test('openInBrowser rejects every exclusion as not_openable', async () => {
  const harness = setup()
  for (const [port, label] of [
    [22, 'foreign process'], [6000, 'bind other'], [5000, 'known service'], [8080, 'own pid'], [17373, 'own hook port'],
  ] as const) {
    assert.deepEqual(await harness.controller.openInBrowser('plugin-a', await idOf(harness, port), true), { ok: false, error: 'not_openable' }, label)
  }
  assert.equal(harness.opened.length, 0)
})

test('openInBrowser rejects stale, foreign, tampered and URL-shaped ids', async () => {
  const harness = setup()
  const id = await idOf(harness, 5173)
  assert.deepEqual(await harness.controller.openInBrowser('plugin-b', id, true), { ok: false, error: 'entry_stale' })
  for (const value of ['http://127.0.0.1:8080/admin', 'http://localhost:5173/', '/admin', '', 5173, null, {}]) {
    const result = await harness.controller.openInBrowser('plugin-a', value, true)
    assert.equal(result.ok, false)
    assert.ok(!result.ok && (result.error === 'invalid_request' || result.error === 'entry_stale'))
  }
  harness.advance(30_001)
  assert.deepEqual(await harness.controller.openInBrowser('plugin-a', id, true), { ok: false, error: 'entry_stale' })
  assert.equal(harness.opened.length, 0)
})

test('openInBrowser detects a gone entry and a reused pid', async () => {
  const harness = setup()
  const id = await idOf(harness, 5173)
  harness.advance(6_000)
  harness.setEntries(ENTRIES.filter(item => item.port !== 5173))
  assert.deepEqual(await harness.controller.openInBrowser('plugin-a', id, true), { ok: false, error: 'entry_stale' })
  harness.setEntries([entry({ startedAt: START + 5_000 })])
  assert.deepEqual(await harness.controller.openInBrowser('plugin-a', id, true), { ok: false, error: 'entry_stale' })
  harness.setEntries([entry({ pid: 4243 })])
  assert.deepEqual(await harness.controller.openInBrowser('plugin-a', id, true), { ok: false, error: 'entry_stale' })
  harness.setEntries(ENTRIES)
  assert.deepEqual(await harness.controller.openInBrowser('plugin-a', id, true), { ok: true, value: { opened: true } })
  harness.setFail(true)
  assert.deepEqual(await harness.controller.openInBrowser('plugin-a', id, true), { ok: false, error: 'port_inventory_unavailable' })
})

test('a worker poll does not invalidate ids held by a panel', async () => {
  const harness = setup()
  const panelId = await idOf(harness, 5173)
  harness.advance(6_000)
  await harness.controller.list('plugin-a')
  assert.deepEqual(await harness.controller.openInBrowser('plugin-a', panelId, true), { ok: true, value: { opened: true } })
})

test('openInBrowser allows 5 opens per minute per plugin and the 6th is rate limited', async () => {
  assert.equal(PLUGIN_LOCAL_PORTS_OPEN_PER_WINDOW, 5)
  const harness = setup()
  const id = await idOf(harness, 5173)
  for (let index = 0; index < 5; index += 1) assert.equal((await harness.controller.openInBrowser('plugin-a', id, true)).ok, true)
  assert.deepEqual(await harness.controller.openInBrowser('plugin-a', id, true), { ok: false, error: 'rate_limited' })
  const other = await idOf(harness, 5173, 'plugin-b')
  assert.equal((await harness.controller.openInBrowser('plugin-b', other, true)).ok, true)
  assert.equal(harness.opened.length, 6)
})

test('openInBrowser maps a failing shell call to host_unavailable', async () => {
  const harness = setup({ openError: true })
  assert.deepEqual(await harness.controller.openInBrowser('plugin-a', await idOf(harness, 5173), true), { ok: false, error: 'host_unavailable' })
})

test('an id is valid for 30 seconds from the list call, not from the possibly older cached snapshot', async () => {
  let clock = START + 100_000
  const controller = new PluginLocalPortsController({
    getContext: () => ({ enabled: true, pluginsEnabled: true, list: true, openInBrowser: true }),
    inventory: { list: async () => ({ entries: ENTRIES, truncated: false, capturedAt: clock - 4_900, platformSupport: 'stable' }) },
    ownPids: () => [999],
    ownPorts: () => [17373],
    openExternal: async () => {},
    signer: createLocalPortTokenSigner(Buffer.alloc(32, 1)),
    now: () => clock,
  })
  const listed = await controller.list('plugin-a')
  assert.ok(listed.ok)
  const id = listed.value.entries.find(item => item.port === 5173)!.id
  clock += 29_999
  assert.deepEqual(await controller.openInBrowser('plugin-a', id, true), { ok: true, value: { opened: true } })
  clock += 2
  assert.deepEqual(await controller.openInBrowser('plugin-a', id, true), { ok: false, error: 'entry_stale' })
})

test('a plugin that ends while its ports are being read again opens nothing', async () => {
  const subject = setup()
  const listed = await subject.controller.list('plugin-a')
  assert.ok(listed.ok)
  const opening = subject.controller.openInBrowser('plugin-a', listed.value.entries[0]!.id, true)
  subject.controller.clearPlugin('plugin-a')
  assert.deepEqual(await opening, { ok: false, error: 'entry_stale' })
  assert.deepEqual(subject.opened, [])
})
