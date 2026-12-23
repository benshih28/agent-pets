import assert from 'node:assert/strict'
import test from 'node:test'
import { createPluginOperations } from '../electron/main/plugin-operations.ts'
import type { PluginSuite } from '../electron/main/plugin-suite.ts'
import { PluginCommandController } from '../electron/plugin-commands.ts'
import { PluginFeedController } from '../electron/plugin-feed.ts'
import { PluginExternalLinkController } from '../electron/plugin-external-links.ts'
import { PluginHostGrantController } from '../electron/plugin-host-grants.ts'
import { PluginNetworkClient } from '../electron/plugin-net.ts'
import { PluginUiMessageGuard } from '../electron/plugin-ui-messages.ts'

const now = () => 1_000
const HOST = 'api.example.com'
const LIMITS = { maxResponseBytes: 64 * 1024, timeoutMs: 5_000, requestsPerMinute: 1 }

function createControllers() {
  return {
    hostGrants: new PluginHostGrantController({ now }),
    commands: new PluginCommandController({
      getContext: () => ({ enabled: true, pluginsEnabled: true, commandIds: ['start'] }),
      dispatch: () => true,
      now,
    }),
    externalLinks: new PluginExternalLinkController({
      getContext: () => ({ enabled: true, pluginsEnabled: true, hosts: [HOST] }),
      openExternal: async () => {},
      now,
    }),
    network: new PluginNetworkClient({
      lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
      request: async () => new Response('ok'),
      now,
    }),
    messageGuard: new PluginUiMessageGuard(now),
    feed: new PluginFeedController({
      emit: () => {},
      isPetVisible: () => true,
      getGlobalState: () => ({ pluginsEnabled: true, dndEnabled: false, rateLimitPer10Min: 300 }),
      getPluginState: () => ({ enabled: true, muted: false, rateLimitPer10Min: 2, name: { 'zh-TW': 'x', 'en-US': 'x' } }),
      isLinkHostAllowed: () => false,
      now,
    }),
  }
}

const resultError = (result: { accepted: boolean; error?: string }) => (result.accepted ? null : result.error)

/** 把每個控制器用到被拒絕為止，再回報下一次是否還被拒絕。 */
async function isBlocked(controllers: ReturnType<typeof createControllers>, pluginId: string) {
  return {
    hostGrants: !controllers.hostGrants.begin(pluginId, HOST, 'reason', []).ok,
    commands: !controllers.commands.invoke(pluginId, 'start').ok,
    externalLinks: !(await controllers.externalLinks.open(pluginId, `https://${HOST}/`, true)).ok,
    network: !(await controllers.network.fetch(pluginId, `https://${HOST}/`, undefined, [HOST], LIMITS)).ok,
    feedDuplicate: resultError(controllers.feed.submit(pluginId, { title: 'x', body: 'x', dedupeKey: 'once' })) === 'duplicate',
    feedRate: resultError(controllers.feed.submit(pluginId, { title: 'y', body: 'y' })) === 'rate_limited',
    toPanel: controllers.messageGuard.consume(pluginId, 'worker-to-panel', 1) !== null,
    toWorker: controllers.messageGuard.consume(pluginId, 'panel-to-worker', 1) !== null,
  }
}

const every = (value: boolean) => ({
  feedDuplicate: value, feedRate: value,
  hostGrants: value, commands: value, externalLinks: value, network: value, toPanel: value, toWorker: value,
})

test('forgetting a removed plugin clears every limit held for it and leaves other plugins alone', async () => {
  const controllers = createControllers()
  for (const id of ['sample', 'other']) for (let count = 0; count < 100; count += 1) await isBlocked(controllers, id)
  assert.deepEqual(await isBlocked(controllers, 'sample'), every(true))

  const removed: string[] = []
  const suite = {
    ...controllers,
    localPorts: { clearPlugin: (id: string) => { removed.push(`ports:${id}`) } },
    themes: { removePlugin: (id: string) => { removed.push(`themes:${id}`) } },
    registry: { read: () => [{ id: 'sample' }], remove: () => ({ ok: true, value: { removed: true, keptData: true } }) },
    preferences: { getPlugin: () => ({ enabled: true, grantedHosts: [] }) },
    secrets: { remove: () => {} },
    badges: { clearPlugin: () => {} },
    eventSource: { clearPlugin: () => {} },
    broker: { removePlugin: () => {}, clearPlugin: () => {} },
    developerWatcher: { unwatch: () => {} },
  } as unknown as PluginSuite
  const operations = createPluginOperations({
    suite: () => suite,
    // 移除流程不讀插件的執行條件。
    contexts: { retire: () => {} } as unknown as Parameters<typeof createPluginOperations>[0]['contexts'],
    sync: async () => {},
    sourceFolders: new Map(),
  })
  assert.equal((await operations.remove('sample', true)).ok, true)

  assert.deepEqual(removed, ['ports:sample', 'themes:sample'])
  assert.deepEqual(await isBlocked(controllers, 'sample'), every(false))
  assert.deepEqual(await isBlocked(controllers, 'other'), every(true))
})
