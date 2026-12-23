import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PluginFeedController, PLUGIN_FEED_DEDUPE_WINDOW_MS, PLUGIN_FEED_RATE_WINDOW_MS,
} from '../electron/plugin-feed.ts'
import { seededRandom } from './support/seeded.mts'

test('seeded random submissions never exceed a rate window or deliver a dedupe key twice within its window', () => {
  for (let seed = 1; seed <= 30; seed += 1) {
    const random = seededRandom(seed)
    let now = 0
    let id = 0
    const controller = new PluginFeedController({
      emit: () => {},
      isPetVisible: () => true,
      getGlobalState: () => ({ pluginsEnabled: true, dndEnabled: false, rateLimitPer10Min: 12 }),
      getPluginState: () => ({ enabled: true, muted: false, rateLimitPer10Min: 5, name: { 'zh-TW': '測試', 'en-US': 'Test' } }),
      isLinkHostAllowed: () => false,
      now: () => now,
      createId: () => `item-${++id}`,
    })
    const accepted: Array<{ at: number; pluginId: string; key: string }> = []
    for (let step = 0; step < 600; step += 1) {
      now += random.chance(0.02) ? PLUGIN_FEED_DEDUPE_WINDOW_MS : random.int(120_000)
      const pluginId = random.pick(['alpha', 'beta', 'gamma'])
      const key = `key-${random.int(40)}`
      const result = controller.submit(pluginId, { title: 'title', body: 'body', dedupeKey: key })
      if (result.accepted) {
        accepted.push({ at: now, pluginId, key })
        controller.complete(result.itemId)
      }
    }
    assert.ok(accepted.length > 100)
    for (const [index, entry] of accepted.entries()) {
      const window = accepted.slice(0, index + 1).filter(other => entry.at - other.at < PLUGIN_FEED_RATE_WINDOW_MS)
      assert.ok(window.length <= 12)
      assert.ok(window.filter(other => other.pluginId === entry.pluginId).length <= 5)
      assert.ok(accepted.slice(0, index).every(other => other.pluginId !== entry.pluginId || other.key !== entry.key
        || entry.at - other.at >= PLUGIN_FEED_DEDUPE_WINDOW_MS))
    }
  }
})
