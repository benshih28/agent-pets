// 插件依錯誤碼決定怎麼處理，所以「先查權限還是先查參數」也是契約。
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { PluginManifest } from '#shared/types/plugin.ts'
import { PluginBroker } from '../electron/plugin-broker.ts'
import { PLUGIN_DATA_READS_PER_MINUTE } from '../electron/plugin-broker.ts'
import { PluginFeedController } from '../electron/plugin-feed.ts'
import { PluginNetworkClient } from '../electron/plugin-net.ts'
import { checkPanelApiCall } from '../electron/plugin-panel/policy.ts'
import { invalid } from './support/invalid.mts'
import { testManifest } from './support/plugin-fixtures.mts'
import { tempDirectory } from './support/temp-dir.mts'

type Grants = Pick<PluginManifest, 'permissions' | 'contributes'>
const NONE: Grants = { permissions: {}, contributes: {} }
const NAME = { 'zh-TW': '測試', 'en-US': 'Test' }

function broker(t: TestContext, grants: Grants): PluginBroker {
  const feed = new PluginFeedController({
    emit: () => {}, isPetVisible: () => true, isLinkHostAllowed: () => false, resolveIconUrl: () => null,
    getGlobalState: () => ({ pluginsEnabled: true, dndEnabled: false, rateLimitPer10Min: 30 }),
    getPluginState: () => ({ enabled: true, muted: false, rateLimitPer10Min: 5, name: NAME }),
  })
  const instance = new PluginBroker({
    userDataDirectory: tempDirectory(t, 'plugin-broker-errors-'),
    getContext: () => ({
      manifest: testManifest({ id: 'sample', ...grants }), enabled: true, pluginsEnabled: true, dndEnabled: false,
      storageBytesPerPlugin: 1_000_000, netLimits: { maxResponseBytes: 1_000, timeoutMs: 1_000, requestsPerMinute: 10 },
    }),
    feed,
    network: invalid<PluginNetworkClient>({ fetch: async () => ({ ok: true, value: 'fetched' }) }),
    onReaction: () => ({ ok: true }),
    onRequestHost: () => true,
    onSecretGet: () => 'secret',
    onSettingsGet: () => ({}),
    onAgentStatusGet: () => [],
    onAgentEmit: () => ({}),
    onBadgeSet: () => ({}),
    onPortsList: () => [],
    onThemeGet: () => invalid({ apiVersion: 1, mode: 'dark', tokens: {} }),
    onLocaleGet: () => 'en-US',
    onDataRead: topic => ({ topic }),
  })
  t.after(() => instance.destroy())
  return instance
}

const settings: NonNullable<Grants['contributes']['settings']> = { type: 'object', properties: {} }
/** `expected` 依序是：沒權限、沒權限且參數錯、有權限、有權限但參數錯。 */
const METHODS: ReadonlyArray<{ method: string; grants: Grants; args: unknown[]; wrong: unknown[]; expected: string }> = [
  { method: 'feed.notify', grants: { permissions: {}, contributes: { feed: true } }, args: [{ title: 'a', body: 'b' }], wrong: [], expected: 'not_permitted not_permitted ok not_permitted' },
  { method: 'pet.react', grants: { permissions: {}, contributes: { reaction: true } }, args: ['happy'], wrong: [], expected: 'not_permitted not_permitted ok invalid_request' },
  { method: 'pet.status', grants: { permissions: { agentStatus: true }, contributes: {} }, args: [], wrong: ['x'], expected: 'not_permitted not_permitted ok invalid_request' },
  { method: 'agent.emit', grants: { permissions: {}, contributes: { eventSource: { family: 'f', displayName: NAME } } }, args: [{}], wrong: [], expected: 'not_permitted not_permitted ok invalid_request' },
  { method: 'badge.set', grants: { permissions: {}, contributes: { badge: true } }, args: [{}], wrong: [], expected: 'not_permitted not_permitted ok invalid_request' },
  { method: 'net.fetch', grants: { permissions: { network: { hosts: ['a.example'] } }, contributes: {} }, args: ['https://a.example'], wrong: [], expected: 'not_permitted not_permitted ok invalid_request' },
  { method: 'net.requestHost', grants: { permissions: { network: { hosts: ['a.example'], userGranted: true } }, contributes: {} }, args: ['b.example', 'why'], wrong: [], expected: 'not_permitted not_permitted ok invalid_request' },
  { method: 'ports.list', grants: { permissions: { localPorts: { list: true } }, contributes: {} }, args: [], wrong: ['x'], expected: 'not_permitted not_permitted ok invalid_request' },
  { method: 'secrets.get', grants: { permissions: { secrets: ['key'] }, contributes: {} }, args: ['key'], wrong: [], expected: 'not_permitted invalid_request ok invalid_request' },
  { method: 'settings.get', grants: { permissions: {}, contributes: { settings } }, args: [], wrong: ['x'], expected: 'not_permitted invalid_request ok invalid_request' },
  { method: 'storage.get', grants: { permissions: { storage: true }, contributes: {} }, args: ['key'], wrong: [], expected: 'not_permitted not_permitted ok invalid_request' },
  { method: 'storage.set', grants: { permissions: { storage: true }, contributes: {} }, args: ['key', 1], wrong: [], expected: 'not_permitted not_permitted ok invalid_request' },
  { method: 'storage.remove', grants: { permissions: { storage: true }, contributes: {} }, args: ['key'], wrong: [], expected: 'not_permitted not_permitted ok invalid_request' },
  { method: 'theme.get', grants: NONE, args: [], wrong: ['x'], expected: 'ok invalid_request ok invalid_request' },
  { method: 'usage.list', grants: { permissions: { usage: true }, contributes: {} }, args: [{}], wrong: [], expected: 'not_permitted not_permitted ok invalid_request' },
  { method: 'quota.get', grants: { permissions: { quota: true }, contributes: {} }, args: [], wrong: ['x'], expected: 'not_permitted not_permitted ok invalid_request' },
  { method: 'turns.list', grants: { permissions: { turns: true }, contributes: {} }, args: [], wrong: ['x', 'y'], expected: 'not_permitted not_permitted ok invalid_request' },
  { method: 'locale.get', grants: NONE, args: [], wrong: ['x'], expected: 'ok invalid_request ok invalid_request' },
  { method: 'log.info', grants: NONE, args: [['x']], wrong: [], expected: 'ok invalid_request ok invalid_request' },
  { method: 'unknown.method', grants: NONE, args: [], wrong: ['x'], expected: 'invalid_request invalid_request invalid_request invalid_request' },
]

test('every method checks permission and arguments in its documented order', async t => {
  for (const { method, grants, args, wrong, expected } of METHODS) {
    const call = async (granted: Grants, given: unknown[]) => {
      const result = await broker(t, granted).handle('sample', { id: '1', method, args: given })
      return result.ok ? 'ok' : result.error
    }
    const actual = [await call(NONE, args), await call(NONE, wrong), await call(grants, args), await call(grants, wrong)]
    assert.equal(actual.join(' '), expected, method)
  }
})

test('host data reads have a budget per topic, and refused calls cost nothing', async t => {
  const instance = broker(t, { permissions: { usage: true, quota: true }, contributes: {} })
  const call = async (pluginId: string, method: string, args: unknown[] = []) => {
    const result = await instance.handle(pluginId, { id: '1', method, args })
    return result.ok ? 'ok' : result.error
  }
  assert.equal(await call('sample', 'quota.get', ['x']), 'invalid_request')
  for (let index = 0; index < PLUGIN_DATA_READS_PER_MINUTE; index += 1) assert.equal(await call('sample', 'quota.get'), 'ok')
  assert.equal(await call('sample', 'quota.get'), 'rate_limited')
  assert.equal(await call('sample', 'usage.list', [{}]), 'ok')
  instance.removePlugin('sample', false)
  assert.equal(await call('sample', 'quota.get'), 'ok', 'a reinstalled plugin starts over')
})

// 面板的檢查在 broker 之前，只看方法與參數個數；權限仍由 broker 或各控制器決定。
const PANEL_METHODS: Readonly<Record<string, number | null>> = {
  'feed.notify': null, 'pet.status': null, 'storage.get': null, 'storage.set': null, 'storage.remove': null, 'settings.get': null,
  'log.info': null, 'log.warn': null, 'log.error': null, 'net.fetch': null, 'theme.get': null,
  'usage.list': null, 'quota.get': null, 'turns.list': null, 'locale.get': null,
  'ui.postMessage': 1, 'links.openExternal': 2, 'ports.list': 0, 'ports.openInBrowser': 2, 'ports.terminate': 2,
}

test('the panel accepts exactly the released methods, with the released argument counts', () => {
  const outcome = (method: string, count: number) => {
    const result = checkPanelApiCall(method, Array.from({ length: count }, () => 'x'))
    return result.ok ? 'ok' : result.error
  }
  for (const [method, count] of Object.entries(PANEL_METHODS)) {
    assert.equal(outcome(method, count ?? 7), 'ok', method)
    if (count !== null) assert.equal(outcome(method, count + 1), 'invalid_request', method)
  }
  for (const method of ['secrets.get', 'net.requestHost', 'pet.react', 'agent.emit', 'badge.set', 'constructor']) {
    assert.equal(outcome(method, 0), 'not_permitted', method)
  }
})
