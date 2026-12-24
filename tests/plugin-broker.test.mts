import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test from 'node:test'
import { PluginBroker, PLUGIN_LOG_MAX_ENTRIES, PLUGIN_RPC_MAX_BYTES } from '../electron/plugin-broker.ts'
import { PluginStorageStore } from '../electron/plugin-broker/storage.ts'
import type { PluginBrokerContext } from '../electron/plugin-broker/types.ts'
import { isJsonValue } from '../electron/plugin-json-value.ts'
import { PluginFeedController } from '../electron/plugin-feed.ts'
import type { PluginManifest } from '#shared/types/plugin.ts'
import { SKIP_WITHOUT_FILE_SYMLINKS } from './support/fs-capabilities.mts'
import { withFsFailure } from './support/fs-failure.mts'
import { invalid } from './support/invalid.mts'
import { tempDirectory } from './support/temp-dir.mts'
import type { TestContext } from 'node:test'

const PLUGIN_NAME = { 'zh-TW': '測試插件', 'en-US': 'Test Plugin' }

function manifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: 'sample',
    name: PLUGIN_NAME,
    version: '1.0.0',
    apiVersion: '1',
    author: 'Test',
    entry: 'dist/main.js',
    permissions: { storage: true },
    contributes: { feed: true, reaction: true },
    ...overrides,
  }
}

function createHarness(t: TestContext, options: {
  pluginManifest?: PluginManifest
  pluginRateLimit?: number
  storageBytesPerPlugin?: number
  onSecretGet?: (pluginId: string, key: string) => string | { ok: false; error: 'secret_unavailable' | 'secret_not_found' }
  onSettingsGet?: (pluginId: string) => Record<string, unknown> | { ok: false; error: 'settings_invalid' }
  onAgentStatusGet?: (pluginId: string) => unknown
  onAgentEmit?: (pluginId: string, event: unknown) => unknown
  onBadgeSet?: (pluginId: string, badge: unknown) => unknown
} = {}) {
  const userDataDirectory = tempDirectory(t, 'plugin-broker-')
  fs.mkdirSync(path.join(userDataDirectory, 'plugins', 'sample'), { recursive: true })
  let now = 1_000_000
  let dndEnabled = false
  const context = {
    manifest: options.pluginManifest ?? manifest(),
    enabled: true,
    pluginsEnabled: true,
    dndEnabled,
    storageBytesPerPlugin: options.storageBytesPerPlugin ?? 1024 * 1024,
  }
  const reactions: unknown[] = []
  const feed = new PluginFeedController({
    emit: () => {},
    isPetVisible: () => true,
    getGlobalState: () => ({ pluginsEnabled: true, dndEnabled, rateLimitPer10Min: 60 }),
    getPluginState: () => ({ enabled: true, muted: false, rateLimitPer10Min: options.pluginRateLimit ?? 5, name: PLUGIN_NAME }),
    isLinkHostAllowed: () => false,
    resolveIconUrl: (pluginId, iconPath) => `agent-pets://plugin/${pluginId}/${iconPath}`,
    now: () => now,
    createId: () => 'feed-item-00000001',
  })
  const broker = new PluginBroker({
    userDataDirectory,
    getContext: () => ({ ...context, dndEnabled }),
    feed,
    onReaction: (_pluginId, reaction) => {
      reactions.push(reaction)
      return { ok: true }
    },
    onSecretGet: options.onSecretGet,
    onSettingsGet: options.onSettingsGet,
    onAgentStatusGet: options.onAgentStatusGet,
    onAgentEmit: options.onAgentEmit,
    onBadgeSet: options.onBadgeSet,
    now: () => now,
  })
  return {
    broker,
    context,
    feed,
    reactions,
    userDataDirectory,
    setDnd: (value: boolean) => { dndEnabled = value; context.dndEnabled = value },
    setNow: (value: number) => { now = value },
    cleanup: () => broker.destroy(),
  }
}

function request(id: string, method: string, args: unknown[] = []) {
  return { id, method, args }
}

test('PluginBroker rejects unknown methods and RPC payloads over 256 KB', (t) => {
  const harness = createHarness(t)
  try {
    assert.deepEqual(harness.broker.handle('sample', request('u1', 'network.fetch')), {
      id: 'u1', ok: false, error: 'invalid_request',
    })
    const tooLarge = harness.broker.handle('sample', request('u2', 'log.info', [[ 'x'.repeat(PLUGIN_RPC_MAX_BYTES) ]]))
    assert.deepEqual(tooLarge, { id: 'u2', ok: false, error: 'too_large' })
    assert.equal(harness.broker.listDiagnostics('sample').some(entry => entry.code === 'too_large'), true)
  } finally {
    harness.cleanup()
  }
})

test('PluginBroker rejects self-asserted plugin identity and ungranted APIs', (t) => {
  const harness = createHarness(t, {
    pluginManifest: manifest({ permissions: {}, contributes: {} }),
  })
  try {
    assert.deepEqual(harness.broker.handle('sample', {
      ...request('spoof', 'feed.notify', [{ title: 'Hello', body: 'World' }]),
      pluginId: 'other-plugin',
    }), { id: 'spoof', ok: false, error: 'invalid_request' })
    assert.deepEqual(harness.broker.handle('sample', request('feed', 'feed.notify', [{ title: 'Hello', body: 'World' }])), {
      id: 'feed', ok: false, error: 'not_permitted',
    })
    assert.deepEqual(harness.broker.handle('sample', request('store', 'storage.set', ['key', 'value'])), {
      id: 'store', ok: false, error: 'not_permitted',
    })
    assert.deepEqual(harness.broker.handle('sample', request('badge', 'badge.set', [{ text: 'READY' }])), {
      id: 'badge', ok: false, error: 'not_permitted',
    })
  } finally {
    harness.cleanup()
  }
})

test('PluginBroker requires contributes.badge and unwraps badge.set success values', (t) => {
  const calls: unknown[] = []
  const harness = createHarness(t, {
    pluginManifest: manifest({ contributes: { badge: true } }),
    onBadgeSet: (pluginId, badge) => { calls.push({ pluginId, badge }); return { set: true } },
  })
  try {
    assert.deepEqual(harness.broker.handle('sample', request('badge-1', 'badge.set', [{ text: 'BUILD', tone: 'info' }])), {
      id: 'badge-1', ok: true, value: { set: true },
    })
    assert.deepEqual(calls, [{ pluginId: 'sample', badge: { text: 'BUILD', tone: 'info' } }])
  } finally {
    harness.cleanup()
  }
})

test('PluginBroker validates reactions, applies DND, and shares feed rate limits', (t) => {
  const harness = createHarness(t, { pluginRateLimit: 1 })
  try {
    const accepted = harness.broker.handle('sample', request('react-1', 'pet.react', ['happy', { ttlMs: 2_000 }]))
    assert.deepEqual(accepted, { id: 'react-1', ok: true, value: { accepted: true } })
    assert.deepEqual(harness.reactions, [{ reaction: 'happy', ttlMs: 2_000 }])
    assert.deepEqual(harness.broker.handle('sample', request('react-2', 'pet.react', ['unknown'])), {
      id: 'react-2', ok: false, error: 'invalid_request',
    })
    assert.deepEqual(harness.broker.handle('sample', request('feed-1', 'feed.notify', [{ title: 'Update', body: 'Ready' }])), {
      id: 'feed-1', ok: false, error: 'rate_limited',
    })

    harness.setNow(1_000_000 + 10 * 60_000)
    harness.setDnd(true)
    assert.deepEqual(harness.broker.handle('sample', request('react-dnd', 'pet.react', ['curious'])), {
      id: 'react-dnd', ok: false, error: 'disabled',
    })
    assert.equal(harness.reactions.length, 1)
  } finally {
    harness.cleanup()
  }
})

test('PluginBroker returns clean feed results and records host startup diagnostics', (t) => {
  const harness = createHarness(t)
  try {
    assert.deepEqual(harness.broker.handle('sample', request('feed-ok', 'feed.notify', [{ title: 'Ready', body: 'Storage is available.' }])), {
      id: 'feed-ok',
      ok: true,
      value: { itemId: 'feed-item-00000001', delivery: 'bubble' },
    })
    harness.broker.recordHostUnavailable('sample')
    assert.deepEqual(harness.broker.listDiagnostics('sample').at(-1), {
      at: 1_000_000,
      code: 'host_unavailable',
      method: 'host.start',
    })
  } finally {
    harness.cleanup()
  }
})

test('removing data is still persisted after the storage limit drops below current usage', (t) => {
  const harness = createHarness(t)
  try {
    harness.broker.handle('sample', request('big', 'storage.set', ['big', 'x'.repeat(100 * 1024)]))
    harness.broker.handle('sample', request('small', 'storage.set', ['small', 1]))
    assert.equal(harness.broker.flushStorage('sample'), true)
    harness.context.storageBytesPerPlugin = 64 * 1024
    assert.deepEqual(harness.broker.handle('sample', request('remove', 'storage.remove', ['small'])), { id: 'remove', ok: true, value: { removed: true } })
    assert.equal(harness.broker.flushStorage('sample'), true)
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(storageFile(harness), 'utf8'))), ['big'])
  } finally {
    harness.cleanup()
  }
})

test('PluginBroker persists storage atomically and rejects values over the configured limit', (t) => {
  const harness = createHarness(t, { storageBytesPerPlugin: 64 * 1024 })
  try {
    assert.deepEqual(harness.broker.handle('sample', request('set', 'storage.set', ['profile', { level: 3 }])), {
      id: 'set', ok: true, value: { stored: true },
    })
    assert.equal(harness.broker.flushStorage('sample'), true)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(harness.userDataDirectory, 'plugins', 'sample', 'data', 'storage.json'), 'utf8')), {
      profile: { level: 3 },
    })
    assert.deepEqual(harness.broker.handle('sample', request('get', 'storage.get', ['profile'])), {
      id: 'get', ok: true, value: { found: true, value: { level: 3 } },
    })
    assert.deepEqual(harness.broker.handle('sample', request('oversize', 'storage.set', ['large', 'x'.repeat(64 * 1024)])), {
      id: 'oversize', ok: false, error: 'too_large',
    })
  } finally {
    harness.cleanup()
  }
})

test('PluginBroker returns declared secrets and non-secret settings directly with coded failures', (t) => {
  const harness = createHarness(t, {
    pluginManifest: manifest({
      permissions: { secrets: ['apiToken', 'missingToken'] },
      contributes: { settings: { type: 'object', properties: {
        apiToken: { type: 'string', format: 'secret' },
        missingToken: { type: 'string', format: 'secret' },
      } } },
    }),
    onSecretGet: (_pluginId, key) => key === 'apiToken' ? 'private-value' : { ok: false, error: 'secret_not_found' },
    onSettingsGet: () => ({ theme: 'compact', enabled: true }),
  })
  try {
    assert.deepEqual(harness.broker.handle('sample', request('secret', 'secrets.get', ['apiToken'])), {
      id: 'secret', ok: true, value: 'private-value',
    })
    assert.deepEqual(harness.broker.handle('sample', request('undeclared', 'secrets.get', ['other'])), {
      id: 'undeclared', ok: false, error: 'not_permitted',
    })
    assert.deepEqual(harness.broker.handle('sample', request('settings', 'settings.get')), {
      id: 'settings', ok: true, value: { theme: 'compact', enabled: true },
    })
    assert.deepEqual(harness.broker.handle('sample', request('secret-missing', 'secrets.get', ['missingToken'])), {
      id: 'secret-missing', ok: false, error: 'secret_not_found',
    })
  } finally { harness.cleanup() }
})

test('pet.status requires agentStatus permission and returns the sanitized projection directly', (t) => {
  const status = [{
    petId: 'pet-main', name: 'Main Pet', agentFamily: 'claude-code',
    previousState: 'thinking', visibleState: 'tool-running', dnd: false, at: 1_000_000,
  }]
  const harness = createHarness(t, {
    pluginManifest: manifest({ permissions: { agentStatus: true } }),
    onAgentStatusGet: () => status,
  })
  try {
    assert.deepEqual(harness.broker.handle('sample', request('status', 'pet.status')), {
      id: 'status', ok: true, value: status,
    })
    assert.deepEqual(harness.broker.handle('sample', request('bad-args', 'pet.status', ['private'])), {
      id: 'bad-args', ok: false, error: 'invalid_request',
    })
  } finally { harness.cleanup() }

  const denied = createHarness(t, { pluginManifest: manifest({ permissions: {} }) })
  try {
    assert.deepEqual(denied.broker.handle('sample', request('denied', 'pet.status')), {
      id: 'denied', ok: false, error: 'not_permitted',
    })
  } finally { denied.cleanup() }
})

test('PluginBroker fails closed for symlinked plugin storage', { skip: SKIP_WITHOUT_FILE_SYMLINKS }, (t) => {
  const harness = createHarness(t)
  const outsidePath = path.join(harness.userDataDirectory, 'outside')
  fs.mkdirSync(outsidePath)
  try {
    fs.symlinkSync(outsidePath, path.join(harness.userDataDirectory, 'plugins', 'sample', 'data'))
    assert.deepEqual(harness.broker.handle('sample', request('read', 'storage.get', ['key'])), {
      id: 'read', ok: false, error: 'disabled',
    })
    assert.equal(harness.broker.flushStorage('sample'), false)
  } finally {
    harness.cleanup()
  }
})

test('PluginBroker keeps only the latest 200 bounded plain-text log messages', (t) => {
  const harness = createHarness(t)
  try {
    for (let index = 0; index < PLUGIN_LOG_MAX_ENTRIES + 5; index += 1) {
      assert.deepEqual(harness.broker.handle('sample', request(`log-${index}`, 'log.info', [[`<message ${index}>`]])), {
        id: `log-${index}`, ok: true, value: { logged: true },
      })
    }
    const entries = harness.broker.listLogs('sample')
    assert.equal(entries.length, PLUGIN_LOG_MAX_ENTRIES)
    assert.equal(entries[0]?.message, '<message 5>')
    assert.equal(entries.at(-1)?.message, '<message 204>')
    assert.equal(entries.every(entry => entry.message.length <= 1_000), true)
  } finally {
    harness.cleanup()
  }
})

test('agent.emit reaches only the observe-only event source callback', (t) => {
  const calls = new Map<string, number>()
  const hit = (name: string) => calls.set(name, (calls.get(name) ?? 0) + 1)
  const hostCapabilityCalls = {
    feedSubmit: 0,
    reaction: 0,
    agentStatus: 0,
    secrets: 0,
    settings: 0,
    badge: 0,
  }
  const harness = createHarness(t, {
    pluginManifest: manifest({ contributes: {
      eventSource: { family: 'build-watch', displayName: { 'zh-TW': '建置狀態', 'en-US': 'Build state' } },
    } }),
    onAgentEmit: (_pluginId, event) => {
      hit('eventSource')
      return event && typeof event === 'object' && 'state' in event ? { accepted: true } : { ok: false, error: 'invalid_request' }
    },
    onAgentStatusGet: () => { hostCapabilityCalls.agentStatus += 1; hit('agentStatus'); return null },
    onSecretGet: () => { hostCapabilityCalls.secrets += 1; hit('secrets'); return 'secret' },
    onSettingsGet: () => { hostCapabilityCalls.settings += 1; hit('settings'); return {} },
    onBadgeSet: () => { hostCapabilityCalls.badge += 1; hit('badge'); return { set: true } },
  })
  const feedSubmit = harness.feed.submit.bind(harness.feed)
  harness.feed.submit = (...args) => { hostCapabilityCalls.feedSubmit += 1; hit('feed'); return feedSubmit(...args) }
  const reactionCallback = harness.reactions.push.bind(harness.reactions)
  harness.reactions.push = (...args) => { hostCapabilityCalls.reaction += args.length; return reactionCallback(...args) }
  try {
    assert.deepEqual(harness.broker.handle('sample', request('event', 'agent.emit', [{ sessionId: 'build-1', state: 'thinking' }])), {
      id: 'event', ok: true, value: { accepted: true },
    })
    assert.deepEqual([...calls.entries()], [['eventSource', 1]])
    assert.equal(harness.reactions.length, 0)
    assert.deepEqual(hostCapabilityCalls, {
      feedSubmit: 0,
      reaction: 0,
      agentStatus: 0,
      secrets: 0,
      settings: 0,
      badge: 0,
    })
  } finally { harness.cleanup() }
})

const STORAGE_LIMIT = 64 * 1024

function storageFile(harness: ReturnType<typeof createHarness>): string {
  return path.join(harness.userDataDirectory, 'plugins', 'sample', 'data', 'storage.json')
}

function serializedBytes(values: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(values), 'utf8')
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

test('storage size accounting matches a full re-serialization across random set/remove sequences', (t) => {
  const keys = ['a', 'b', '1', '10', '鍵', 'emoji🐾', 'quote"key', 'back\\slash', 'k'.repeat(128)]
  // 單獨的代理字元會被 JSON.stringify 跳脫成 6 個位元組，用來確認容量是照序列化結果計算。
  const fragments = ['x', '中', '🐾', '"', '\\', '\n', String.fromCharCode(0xd800), 'é']
  for (const seed of [1, 7, 42]) {
    const harness = createHarness(t, { storageBytesPerPlugin: STORAGE_LIMIT })
    try {
      const random = seededRandom(seed)
      const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T
      const model: Record<string, unknown> = {}
      let accepted = 0
      let rejected = 0
      for (let step = 0; step < 400; step += 1) {
        const key = pick(keys)
        if (random() < 0.2) {
          const response = harness.broker.handle('sample', request(`r${step}`, 'storage.remove', [key]))
          const removed = Object.hasOwn(model, key)
          delete model[key]
          assert.deepEqual(response, { id: `r${step}`, ok: true, value: { removed } }, `seed ${seed} step ${step}`)
          continue
        }
        const text = pick(fragments).repeat(Math.floor(random() * 9_000))
        const value = pick([
          () => text,
          () => ({ text, n: random() < 0.5 ? -0 : 1e21, nested: [0.1, null, true, { deep: text.slice(0, 5) }] }),
          () => [text, text.slice(0, 3)],
          () => Math.floor(random() * 1_000_000) / 7,
        ])()
        const candidate = { ...model, [key]: JSON.parse(JSON.stringify(value)) as unknown }
        const fits = serializedBytes(candidate) <= STORAGE_LIMIT
        const response = harness.broker.handle('sample', request(`s${step}`, 'storage.set', [key, value]))
        if (fits) {
          model[key] = candidate[key]
          accepted += 1
          assert.deepEqual(response, { id: `s${step}`, ok: true, value: { stored: true } }, `seed ${seed} step ${step}`)
        } else {
          rejected += 1
          assert.deepEqual(response, { id: `s${step}`, ok: false, error: 'too_large' }, `seed ${seed} step ${step}`)
        }
      }
      assert.ok(accepted > 50 && rejected > 20, `seed ${seed} should exercise both outcomes (${accepted}/${rejected})`)
      for (const key of keys) {
        const found = Object.hasOwn(model, key)
        assert.deepEqual(harness.broker.handle('sample', request('g', 'storage.get', [key])), {
          id: 'g', ok: true, value: { found, value: found ? model[key] : null },
        })
      }
      assert.equal(harness.broker.flushStorage('sample'), true)
      assert.deepEqual(JSON.parse(fs.readFileSync(storageFile(harness), 'utf8')), JSON.parse(JSON.stringify(model)))
    } finally {
      harness.cleanup()
    }
  }
})

test('storage accepts a write that lands exactly on the limit and rejects one byte more, including data loaded from disk', (t) => {
  const harness = createHarness(t, { storageBytesPerPlugin: STORAGE_LIMIT })
  try {
    const initial = { '既有': '中文🐾', list: [1, 2, 3] }
    fs.mkdirSync(path.dirname(storageFile(harness)), { recursive: true })
    fs.writeFileSync(storageFile(harness), JSON.stringify(initial, null, 2))
    const base = serializedBytes({ ...initial, fill: '' })
    const exact = 'x'.repeat(STORAGE_LIMIT - base)
    assert.equal(serializedBytes({ ...initial, fill: exact }), STORAGE_LIMIT)
    assert.deepEqual(harness.broker.handle('sample', request('over', 'storage.set', ['fill', `${exact}x`])), {
      id: 'over', ok: false, error: 'too_large',
    })
    assert.deepEqual(harness.broker.handle('sample', request('exact', 'storage.set', ['fill', exact])), {
      id: 'exact', ok: true, value: { stored: true },
    })
    assert.deepEqual(harness.broker.handle('sample', request('short', 'storage.set', ['fill', 'y'])), {
      id: 'short', ok: true, value: { stored: true },
    })
    assert.deepEqual(harness.broker.handle('sample', request('rm', 'storage.remove', ['list'])), {
      id: 'rm', ok: true, value: { removed: true },
    })
    const freed = serializedBytes({ '既有': initial['既有'], fill: '' })
    assert.deepEqual(harness.broker.handle('sample', request('refill', 'storage.set', ['fill', 'z'.repeat(STORAGE_LIMIT - freed)])), {
      id: 'refill', ok: true, value: { stored: true },
    })
    assert.deepEqual(harness.broker.handle('sample', request('one-more', 'storage.set', ['extra', 0])), {
      id: 'one-more', ok: false, error: 'too_large',
    })
    assert.equal(harness.broker.flushStorage('sample'), true)
    assert.equal(fs.statSync(storageFile(harness)).size <= STORAGE_LIMIT + 64, true)
    assert.equal(serializedBytes(JSON.parse(fs.readFileSync(storageFile(harness), 'utf8')) as Record<string, unknown>), STORAGE_LIMIT)
  } finally {
    harness.cleanup()
  }
})

test('storage filled up to the limit is readable again after a restart, whatever its shape or a later lower limit', (t) => {
  const harness = createHarness(t, { storageBytesPerPlugin: 2 * STORAGE_LIMIT })
  try {
    // 小元素多的陣列縮排後會大上好幾倍。
    const value = Array.from({ length: Math.floor((2 * STORAGE_LIMIT - 100) / 3) }, () => [])
    assert.equal((harness.broker.handle('sample', request('set', 'storage.set', ['list', value])) as { ok: boolean }).ok, true)
    assert.equal(harness.broker.flushStorage('sample'), true)
    assert.equal(fs.statSync(storageFile(harness)).size <= 2 * STORAGE_LIMIT, true)
    harness.context.storageBytesPerPlugin = STORAGE_LIMIT
    harness.broker.removePlugin('sample', true)
    assert.deepEqual(harness.broker.handle('sample', request('get', 'storage.get', ['list'])), {
      id: 'get', ok: true, value: { found: true, value },
    })
  } finally {
    harness.cleanup()
  }
})

test('storage.get never reads inherited Object.prototype members after writes', (t) => {
  const harness = createHarness(t, { storageBytesPerPlugin: STORAGE_LIMIT })
  try {
    assert.deepEqual(harness.broker.handle('sample', request('set', 'storage.set', ['a', 1])), {
      id: 'set', ok: true, value: { stored: true },
    })
    assert.deepEqual(harness.broker.handle('sample', request('rm', 'storage.remove', ['a'])), {
      id: 'rm', ok: true, value: { removed: true },
    })
    for (const key of ['toString', 'hasOwnProperty', 'valueOf']) {
      assert.deepEqual(harness.broker.handle('sample', request('get', 'storage.get', [key])), {
        id: 'get', ok: true, value: { found: false, value: null },
      })
    }
  } finally {
    harness.cleanup()
  }
})

test('storage that could not be read once is read again on the next call', async t => {
  const h = createHarness(t)
  const directory = path.join(h.userDataDirectory, 'plugins', 'sample', 'data')
  fs.mkdirSync(directory)
  fs.writeFileSync(path.join(directory, 'storage.json'), JSON.stringify({ key: 'kept' }))
  const get = (id: string) => h.broker.handle('sample', request(id, 'storage.get', ['key']))
  const blocked = await withFsFailure('openSync', target => target.includes('storage.json'), () => get('1'), 'EACCES')
  assert.match(JSON.stringify(blocked), /disabled/)
  assert.match(JSON.stringify(get('2')), /"value":"kept"/)
})

test('storage that failed to write is written when the broker shuts down', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = createHarness(t)
  h.broker.handle('sample', request('1', 'storage.set', ['key', 'kept']))
  const file = path.join(h.userDataDirectory, 'plugins', 'sample', 'data', 'storage.json')
  await withFsFailure('renameSync', target => target.includes('storage.json'), () => t.mock.timers.runAll(), 'EIO')
  assert.equal(fs.existsSync(file), false)
  h.broker.destroy()
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { key: 'kept' })
  // 沒有新變動就不再寫。
  fs.rmSync(file)
  h.broker.destroy()
  assert.equal(fs.existsSync(file), false)
})

test('whatever storage accepted is readable after a restart, however deep or wide the whole file is', t => {
  const root = tempDirectory(t, 'plugin-storage-shape-')
  fs.mkdirSync(path.join(root, 'plugins', 'sample-plugin'), { recursive: true })
  const context = invalid<PluginBrokerContext>({ manifest: { permissions: { storage: true } }, storageBytesPerPlugin: 5_000_000 })
  const diagnosed: string[] = []
  const open = () => new PluginStorageStore({ userDataDirectory: root, diagnose: (_id, code) => { diagnosed.push(code) } })
  let deepest: unknown = 1
  while (isJsonValue([deepest])) deepest = [deepest]
  const first = open()
  assert.deepEqual(first.handle('sample-plugin', context, 'storage.set', ['deep', deepest]), { stored: true })
  for (let index = 0; index < 50_001; index += 1) first.handle('sample-plugin', context, 'storage.set', [`k${index}`, 1])
  first.destroy()
  const next = open()
  assert.deepEqual(next.handle('sample-plugin', context, 'storage.get', ['deep']), { found: true, value: deepest })
  assert.deepEqual(next.handle('sample-plugin', context, 'storage.remove', ['k50000']), { removed: true })
  next.destroy()
  assert.deepEqual(diagnosed, [])
})
