import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import {
  createCatalogNetworkGateway,
  createPluginCatalogService,
  decodeCatalogBase64,
} from '../electron/main/plugin-catalog-service.ts'
import type { PluginFeedController } from '../electron/plugin-feed.ts'
import type { PluginNetworkClient } from '../electron/plugin-net.ts'
import type { PluginPreferencesStore } from '../electron/plugin-preferences.ts'
import type { PluginRegistry } from '../electron/plugin-registry.ts'
import { fakeService } from './support/fake-service.mts'

const CATALOG_URL = 'https://raw.githubusercontent.com/example/agent-pets-catalog/main/registry.json'
// 以片段組合：ipc-inventory 以子字串比對 preload API 名稱，完整字串會把這個測試誤列為 agentPets API 的測試。
const E2E_KEY = ['__agent', 'PetsE2E'].join('')

interface FakeOptions {
  /** 插件服務還沒啟動或已結束。 */
  available?: boolean
  enabled?: boolean
  lastDay?: string | null
  // 部分案例刻意回傳不符 PluginNetworkClient 形狀的值，所以只約束到成員名稱。
  network?: Parameters<typeof fakeService<PluginNetworkClient>>[0] | null
}

function setup(t: TestContext, options: FakeOptions = {}) {
  try { t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] }) } catch {}
  const calls: string[] = []
  let available = options.available ?? true
  const settings = { url: CATALOG_URL }
  const plugins = {
    // 沒有給網路時，任何一次連線都算錯。
    network: fakeService<PluginNetworkClient>(options.network ?? { fetch: async () => { throw new Error('unexpected network access') } }),
    registry: fakeService<PluginRegistry>({ list: () => [] }),
    preferences: fakeService<PluginPreferencesStore>({
      get: () => ({
        onlineCatalogEnabled: options.enabled ?? false,
        dailyUpdateCheck: true,
        catalogUrl: settings.url,
      }),
      getLastCatalogAutoCheckDay: () => { calls.push('due?'); return options.lastDay ?? null },
      setLastCatalogAutoCheckDay: (day: string) => { calls.push(`day:${day}`) },
    }),
    feed: fakeService<PluginFeedController>({
      addSystemNotification: (...args: unknown[]) => { calls.push(`notify:${String(args[2])}|${String(args[3])}`) },
    }),
  }
  const service = createPluginCatalogService({
    plugins: () => (available ? plugins : null),
    appVersion: () => '1.13.1',
    translate: (key, params) => `${key}${params ? JSON.stringify(params) : ''}`,
  })
  const gateway = () => createCatalogNetworkGateway(() => (available ? plugins.network : undefined))
  return { service, gateway, settings, options, calls, wakes: () => calls.filter(call => call === 'due?').length, setAvailable: (value: boolean) => { available = value } }
}

function withE2e(value: unknown, body: () => Promise<void>): Promise<void> {
  const had = Reflect.has(globalThis, E2E_KEY)
  const previous: unknown = Reflect.get(globalThis, E2E_KEY)
  Reflect.set(globalThis, E2E_KEY, value)
  return body().finally(() => {
    if (had) Reflect.set(globalThis, E2E_KEY, previous)
    else Reflect.deleteProperty(globalThis, E2E_KEY)
  })
}

const HOUR = 60 * 60 * 1_000
// 同一時間只會有一次檢查在跑，等它結束下一次才算數。
const settle = () => new Promise(resolve => setImmediate(resolve))

test('auto-check checks at once and then hourly, no matter how often it is initialized', async t => {
  const { service, wakes } = setup(t, { enabled: true, lastDay: '9999-01-01' })
  service.initializeAutoCheck()
  service.initializeAutoCheck()
  assert.equal(wakes(), 1)
  await settle()
  t.mock.timers.tick(HOUR)
  assert.equal(wakes(), 2)
  await settle()
  service.checkIfDue()
  assert.equal(wakes(), 3)
  service.dispose()
})

test('auto-check does nothing until the plugin services exist', t => {
  const { service, wakes, setAvailable } = setup(t, { enabled: true, available: false })
  service.initializeAutoCheck()
  service.checkIfDue()
  setAvailable(true)
  t.mock.timers.tick(HOUR * 2)
  assert.equal(wakes(), 0)
})

test('the hourly timer wakes the schedule and dispose stops it', async t => {
  const { service, calls, wakes } = setup(t, { enabled: true, lastDay: '2000-01-01' })
  service.initializeAutoCheck()
  await settle()
  assert.equal(calls.filter(call => call.startsWith('day:')).length, 1)
  const first = wakes()
  t.mock.timers.tick(HOUR)
  const second = wakes()
  assert.ok(second > first)
  service.dispose()
  t.mock.timers.tick(5 * HOUR)
  assert.equal(wakes(), second)
  service.dispose()
})

test('dispose before any initialization is a no-op', t => {
  const { service, wakes } = setup(t, { enabled: true })
  service.dispose()
  t.mock.timers.tick(HOUR * 2)
  assert.equal(wakes(), 0)
})

test('the fetched catalog counts only while it is still the configured, enabled one', async t => {
  const listed = {
    id: 'sample-plugin', name: { 'zh-TW': '範例', 'en-US': 'Sample' }, description: { 'zh-TW': '測試', 'en-US': 'Test' }, author: 'A',
    versions: [{ version: '1.0.0', apiVersion: '1', url: 'https://github.com/example/c/releases/download/v1/p.zip', sha256: 'a'.repeat(64), size: 3, publishedAt: '2026-01-01T00:00:00Z' }],
  }
  const body = JSON.stringify({ schemaVersion: 1, plugins: [listed] })
  const state = setup(t, { enabled: true, network: { fetch: async () => ({ ok: true, value: { status: 200, body, isBase64Encoded: false } }) } })
  assert.equal(state.service.isListed('sample-plugin'), false)
  assert.equal((await state.service.list()).ok, true)
  assert.equal(state.service.isListed('sample-plugin'), true)
  state.options.enabled = false
  assert.equal(state.service.isListed('sample-plugin'), false)
  assert.deepEqual(await state.service.planInstall('sample-plugin', '1.0.0'), { ok: false, error: 'catalog_disabled' })
  state.options.enabled = true
  state.settings.url = 'https://raw.githubusercontent.com/example/other/main/registry.json'
  assert.equal(state.service.isListed('sample-plugin'), false)
  assert.deepEqual(await state.service.planInstall('sample-plugin', '1.0.0'), { ok: false, error: 'catalog_unavailable' })
})

test('checkUpdates refuses when services are missing or auto-check is disabled', async t => {
  const missing = setup(t, { available: false })
  await assert.rejects(missing.service.checkUpdates(), /services unavailable/)
  const disabled = setup(t, { enabled: false })
  await assert.rejects(disabled.service.checkUpdates(), /auto-check disabled/)
})

test('the e2e fixture replaces the network for registry and archive downloads', async t => {
  const { gateway } = setup(t)
  const bytes = Buffer.from('plugin-archive')
  const downloadUrl = 'https://github.com/example/agent-pets-catalog/releases/download/v1/p.zip'
  await withE2e({
    catalogFixture: {
      registry: { schemaVersion: 1, plugins: [] },
      downloads: { [downloadUrl]: bytes.toString('base64') },
    },
  }, async () => {
    const loaded = await gateway().load(CATALOG_URL)
    assert.deepEqual(loaded, { ok: true, value: { schemaVersion: 1, plugins: [] } })
    const downloaded = await gateway().download({
      version: '1.0.0',
      apiVersion: '1',
      url: downloadUrl,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.byteLength,
      publishedAt: '2026-01-01T00:00:00Z',
    })
    assert.equal(downloaded.ok, true)
    assert.deepEqual(downloaded.ok && Buffer.from(downloaded.value), bytes)
  })
})

test('e2e mode without a fixture never falls through to the network', async t => {
  let fetched = false
  const { gateway } = setup(t, { network: { fetch: async () => { fetched = true } } })
  await withE2e({}, async () => {
    assert.deepEqual(await gateway().load(CATALOG_URL), { ok: false, error: 'catalog_unavailable' })
  })
  await withE2e(undefined, async () => {
    assert.deepEqual(await gateway().load(CATALOG_URL), { ok: false, error: 'catalog_unavailable' })
  })
  assert.equal(fetched, false)
})

test('network responses map to the established catalog errors', async t => {
  const respond = (status: number, body = '') => ({
    fetch: async () => ({ ok: true, value: { status, body, isBase64Encoded: false } }),
  })
  assert.deepEqual(await setup(t, { network: respond(404) }).gateway().load(CATALOG_URL),
    { ok: false, error: 'catalog_not_found' })
  assert.deepEqual(await setup(t, { network: respond(500) }).gateway().load(CATALOG_URL),
    { ok: false, error: 'catalog_unavailable' })
  assert.deepEqual(await setup(t, { available: false }).gateway().load(CATALOG_URL),
    { ok: false, error: 'catalog_unavailable' })
  assert.deepEqual(await setup(t, { network: respond(200, JSON.stringify({ schemaVersion: 1, plugins: [] })) }).gateway().load(CATALOG_URL),
    { ok: true, value: { schemaVersion: 1, plugins: [] } })
  const encoded = Buffer.from(JSON.stringify({ schemaVersion: 1, plugins: [] })).toString('base64')
  const base64Network = { fetch: async () => ({ ok: true, value: { status: 200, body: encoded, isBase64Encoded: true } }) }
  assert.equal((await setup(t, { network: base64Network }).gateway().load(CATALOG_URL)).ok, true)
})

test('only allow-listed catalog hosts are ever requested', async t => {
  let fetched = false
  const { gateway } = setup(t, { network: { fetch: async () => { fetched = true } } })
  assert.deepEqual(await gateway().load('https://example.com/registry.json'), { ok: false, error: 'host_not_allowed' })
  assert.equal(fetched, false)
})

test('decodeCatalogBase64 accepts canonical base64 only', () => {
  assert.deepEqual(Buffer.from(decodeCatalogBase64('aGVsbG8=')), Buffer.from('hello'))
  for (const bad of ['', 'aGVsbG8', 'aGVsbG8==', 'a GVsbG8=', 'aGVsbG9=', 42, null, undefined, 'x'.repeat(36_000_004)]) {
    assert.throws(() => decodeCatalogBase64(bad), /Invalid catalog base64/, String(bad).slice(0, 12))
  }
})
