// 限流與去重：只看呼叫端給的時間。不變量：任一長度 RATE_WINDOW 的時間窗內，record 過的次數不超過當時的限額。
import { KeyedLimiter } from '../keyed-limiter.ts'
import { SlidingWindowLimiter } from '../sliding-window-limiter.ts'
import { evictOldest } from '#shared/utils/bounded-map.ts'
import { PLUGIN_RATE_BOUNDS, PLUGIN_RESOURCE_BOUNDS } from '#shared/types/plugin-resources.ts'

export const PLUGIN_FEED_RATE_WINDOW_MS = 10 * 60 * 1_000
export const PLUGIN_FEED_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1_000
export const PLUGIN_FEED_DEFAULT_PLUGIN_RATE = PLUGIN_RATE_BOUNDS.default
export const PLUGIN_FEED_DEFAULT_GLOBAL_RATE = PLUGIN_RESOURCE_BOUNDS.globalFeedPer10Min.default
export const PLUGIN_FEED_MAX_DEDUPE_KEYS = 500

export class PluginFeedAdmission {
  private readonly recentGlobal = new SlidingWindowLimiter(PLUGIN_FEED_RATE_WINDOW_MS, PLUGIN_FEED_DEFAULT_GLOBAL_RATE)
  private readonly recentByPlugin = new KeyedLimiter(PLUGIN_FEED_RATE_WINDOW_MS, PLUGIN_FEED_DEFAULT_PLUGIN_RATE)
  private readonly recentDedupe = new Map<string, number>()

  isDuplicate(identity: string, now: number): boolean {
    this.pruneDedupe(now)
    return this.recentDedupe.has(identity)
  }

  rememberDedupe(identity: string, now: number): void {
    this.pruneDedupe(now)
    this.recentDedupe.delete(identity)
    this.recentDedupe.set(identity, now)
    evictOldest(this.recentDedupe, PLUGIN_FEED_MAX_DEDUPE_KEYS)
  }

  clearPlugin(pluginId: string): void {
    this.recentByPlugin.forget(pluginId)
    for (const identity of this.recentDedupe.keys()) {
      if (identity.startsWith(`${pluginId}\u0000`)) this.recentDedupe.delete(identity)
    }
  }

  private pruneDedupe(now: number): void {
    for (const [identity, timestamp] of this.recentDedupe) {
      if (now - timestamp >= PLUGIN_FEED_DEDUPE_WINDOW_MS) this.recentDedupe.delete(identity)
    }
  }

  private pruneRates(now: number): void {
    this.recentGlobal.prune(now)
    this.recentByPlugin.prune(now)
  }

  retryAfter(pluginId: string, pluginLimit: number, globalLimit: number, now: number): number | null {
    this.pruneRates(now)
    const pluginRate = this.recentByPlugin.check(pluginId, now, pluginLimit)
    if (pluginRate && !pluginRate.allowed) return Math.min(PLUGIN_FEED_RATE_WINDOW_MS, pluginRate.retryAfterMs)
    const globalRate = this.recentGlobal.check(now, globalLimit)
    return globalRate.allowed ? null : Math.min(PLUGIN_FEED_RATE_WINDOW_MS, globalRate.retryAfterMs)
  }

  record(pluginId: string, now: number): void {
    this.recentGlobal.record(now, pluginId)
    this.recentByPlugin.record(pluginId, now)
  }
}
