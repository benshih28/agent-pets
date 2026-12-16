import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { parsePluginManifest } from '../electron/plugin-manifest.ts'

const example = path.resolve('docs/plugins/examples/port-manager')

interface FakeEntry { port: number; pid: number | null; ownedByCurrentUser: boolean; processName: string | null }

async function loadWorker() {
  const module = await import(pathToFileURL(path.join(example, 'dist/main.js')).href) as { default: { activate(api: unknown): Promise<void> } }
  const snapshots: Array<FakeEntry[] | Error> = []
  const notifications: Array<{ title: string; body: string; dedupeKey: string; link?: string }> = []
  const warnings: string[] = []
  let tick: () => Promise<void> = async () => {}
  let interval = 0
  const api = {
    schedule: { every: (seconds: number, callback: () => Promise<void>) => { interval = seconds; tick = callback; return () => {} } },
    ports: {
      list: async () => {
        const next = snapshots.shift()
        if (next instanceof Error) throw next
        return { entries: next ?? [], truncated: false, capturedAt: Date.now(), platformSupport: 'stable' }
      },
    },
    feed: { notify: async (item: { title: string; body: string; dedupeKey: string }) => { notifications.push(item) } },
    log: { warn: (message: string) => { warnings.push(message) } },
  }
  return { module, api, snapshots, notifications, warnings, tick: () => tick(), interval: () => interval }
}

const entry = (port: number, pid: number | null = port, owned = true): FakeEntry => ({ port, pid, ownedByCurrentUser: owned, processName: `node${port}` })
const coded = (code: string) => Object.assign(new Error(code), { code })

test('the manifest is valid, declares localPorts with the minimum schedule and no network or links', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(example, 'plugin.json'), 'utf8')) as Record<string, unknown>
  const parsed = parsePluginManifest(manifest)
  assert.equal(parsed.ok, true)
  const permissions = manifest.permissions as Record<string, unknown>
  assert.deepEqual(permissions.localPorts, { list: true, openInBrowser: true, terminate: true })
  assert.deepEqual(permissions.schedule, { minIntervalSec: 30 })
  assert.equal('network' in permissions || 'links' in permissions, false)
})

test('the first poll is a silent baseline and later polls notify once about newly appeared owned ports', async () => {
  const { module, api, snapshots, notifications, tick, interval } = await loadWorker()
  snapshots.push([entry(3000), entry(5432, null, false)], [entry(3000), entry(5173), entry(8080), entry(9999, null, false)], [entry(3000), entry(5173), entry(8080)])
  await module.default.activate(api)
  assert.equal(interval(), 30)
  assert.equal(notifications.length, 0)
  await tick()
  assert.equal(notifications.length, 1)
  assert.match(notifications[0]!.body, /node5173 :5173/)
  assert.match(notifications[0]!.body, /node8080 :8080/)
  assert.doesNotMatch(notifications[0]!.body, /3000|9999|5432/)
  assert.equal('link' in notifications[0]!, false)
  await tick()
  assert.equal(notifications.length, 1)
})

test('a restarted process on the same port counts as new because the key includes the pid', async () => {
  const { module, api, snapshots, notifications, tick } = await loadWorker()
  snapshots.push([{ ...entry(3000), pid: 10 }], [{ ...entry(3000), pid: 11 }])
  await module.default.activate(api)
  await tick()
  assert.equal(notifications.length, 1)
})

test('rate_limited and port_inventory_unavailable are quiet and keep the previous baseline', async () => {
  const { module, api, snapshots, notifications, warnings, tick } = await loadWorker()
  snapshots.push([entry(3000)], coded('rate_limited'), coded('port_inventory_unavailable'), [entry(3000)], coded('boom'))
  await module.default.activate(api)
  await tick()
  await tick()
  await tick()
  assert.deepEqual([notifications.length, warnings.length], [0, 0])
  await tick()
  assert.deepEqual([notifications.length, warnings.length], [0, 1])
})

test('a long list is summarised within the feed title and body limits', async () => {
  const { module, api, snapshots, notifications, tick } = await loadWorker()
  snapshots.push([], Array.from({ length: 30 }, (_, index) => ({ ...entry(4000 + index), processName: 'x'.repeat(64) })))
  await module.default.activate(api)
  await tick()
  assert.ok(notifications[0]!.title.length <= 60)
  assert.ok(notifications[0]!.body.length <= 240)
  assert.match(notifications[0]!.body, /\+26$/)
})

test('the panel renders host data only through DOM text APIs', () => {
  const ui = fs.readdirSync(path.join(example, 'ui')).map(name => fs.readFileSync(path.join(example, 'ui', name), 'utf8')).join('\n')
  assert.doesNotMatch(ui, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/)
  assert.match(ui, /textContent/)
})
