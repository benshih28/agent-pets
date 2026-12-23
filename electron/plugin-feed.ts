// 通知的受理與泡泡投遞；正規化、限流去重、鈴鐺紀錄在 plugin-feed/。
import { readClock } from './read-clock.ts'
import { randomUUID } from 'node:crypto'
import { PluginFeedQueue, type PluginFeedQueueEntry } from './plugin-feed-queue.ts'
import type { PluginFeedItem, PluginLocalizedText } from '#shared/types/plugin.ts'
import { isValidPetId } from '#shared/utils/pet-id.ts'
import { PLUGIN_RATE_BOUNDS, PLUGIN_RESOURCE_BOUNDS } from '#shared/types/plugin-resources.ts'
import { normalizePresentationMessage } from './presentation-controller.ts'
import { isPluginId, isSafeItemId } from '#shared/types/id-patterns.ts'
import { isRecord } from '#shared/utils/value-guards.ts'
import { PluginFeedAdmission } from './plugin-feed/admission.ts'
import { cloneFeedItem, PluginNotificationCenter } from './plugin-feed/center.ts'
import { normalizeFeedInput, normalizeLocalizedName, PLUGIN_FEED_DEFAULT_TTL_MS, safeRateLimit, type NormalizedFeedInput } from './plugin-feed/normalize.ts'
import type {
  PluginFeedControllerOptions, PluginFeedGlobalState, PluginFeedNotification, PluginFeedPluginState, PluginFeedRateResult, PluginFeedSubmitResult,
} from './plugin-feed/types.ts'

export {
  PLUGIN_FEED_DEDUPE_WINDOW_MS, PLUGIN_FEED_DEFAULT_GLOBAL_RATE, PLUGIN_FEED_DEFAULT_PLUGIN_RATE, PLUGIN_FEED_MAX_DEDUPE_KEYS, PLUGIN_FEED_RATE_WINDOW_MS,
} from './plugin-feed/admission.ts'
export { PLUGIN_FEED_MAX_CENTER_ITEMS, PLUGIN_FEED_MAX_PER_PLUGIN } from './plugin-feed/center.ts'
export { PLUGIN_FEED_DEFAULT_TTL_MS } from './plugin-feed/normalize.ts'
export type * from './plugin-feed/types.ts'

export const PLUGIN_FEED_MAX_QUEUE_DEPTH = 8

export class PluginFeedController {
  private readonly emitItem: (item: PluginFeedItem) => void
  private readonly isPetVisible: () => boolean
  private readonly getGlobalState: () => PluginFeedGlobalState
  private readonly getPluginState: (pluginId: string) => PluginFeedPluginState | null
  private readonly isLinkHostAllowed: PluginFeedControllerOptions['isLinkHostAllowed']
  private readonly resolveIconUrl?: PluginFeedControllerOptions['resolveIconUrl']
  private readonly now: () => number
  private readonly createId: () => string
  private readonly admission = new PluginFeedAdmission()
  private readonly queue = new PluginFeedQueue()
  private readonly center: PluginNotificationCenter
  private activeId: string | null = null
  private hiddenLatest: PluginFeedQueueEntry | null = null
  private lastVisibility: boolean | null = null

  constructor(options: PluginFeedControllerOptions) {
    this.emitItem = options.emit
    this.center = new PluginNotificationCenter(options.onNotificationsChanged)
    this.isPetVisible = options.isPetVisible
    this.getGlobalState = options.getGlobalState
    this.getPluginState = options.getPluginState
    this.isLinkHostAllowed = options.isLinkHostAllowed
    this.resolveIconUrl = options.resolveIconUrl
    this.now = options.now ?? Date.now
    this.createId = options.createId ?? randomUUID
  }

  submit(pluginId: string, input: unknown): PluginFeedSubmitResult {
    const now = readClock(this.now)
    if (now === null || !isPluginId(pluginId)) return { accepted: false, error: 'invalid_request' }
    this.observeVisibility(now)

    const global = this.readGlobalState()
    const plugin = this.readPluginState(pluginId)
    if (!global || !plugin || !global.pluginsEnabled || !plugin.enabled) {
      return { accepted: false, error: 'disabled' }
    }

    const normalized = normalizeFeedInput(pluginId, input, this.isLinkHostAllowed, this.resolveIconUrl)
    if (!normalized.ok) return { accepted: false, error: normalized.error }
    const dedupeIdentity = normalized.value.dedupeKey
      ? `${pluginId}\u0000${normalized.value.dedupeKey}`
      : null
    if (dedupeIdentity && this.admission.isDuplicate(dedupeIdentity, now)) {
      return { accepted: false, error: 'duplicate' }
    }

    const item = this.createFeedItem(pluginId, plugin.name, plugin.targetPetId ?? null, normalized.value, now)
    if (!item) return { accepted: false, error: 'invalid_request' }

    if (plugin.muted || global.dndEnabled) {
      if (dedupeIdentity) this.admission.rememberDedupe(dedupeIdentity, now)
      this.center.add(item)
      return { accepted: true, itemId: item.id, queued: this.queue.length, delivery: 'center' }
    }

    const retryAfterMs = this.admission.retryAfter(pluginId, plugin.rateLimitPer10Min, global.rateLimitPer10Min, now)
    if (retryAfterMs !== null) {
      if (dedupeIdentity) this.admission.rememberDedupe(dedupeIdentity, now)
      this.center.add(item)
      return { accepted: false, error: 'rate_limited', itemId: item.id, queued: this.queue.length, retryAfterMs }
    }

    this.admission.record(pluginId, now)
    if (dedupeIdentity) this.admission.rememberDedupe(dedupeIdentity, now)
    this.center.add(item)

    if (!this.readVisibility()) {
      this.hiddenLatest = { item, ttlMs: normalized.value.ttlMs }
      return { accepted: true, itemId: item.id, queued: this.queue.length, delivery: 'center' }
    }
    if (this.queue.length >= PLUGIN_FEED_MAX_QUEUE_DEPTH) {
      return { accepted: false, error: 'queue_full', itemId: item.id, queued: this.queue.length }
    }

    this.queue.push(item, normalized.value.ttlMs)
    this.emitNext(now)
    return { accepted: true, itemId: item.id, queued: this.queue.length, delivery: 'bubble' }
  }

  addSystemNotification(pluginId: unknown, pluginName: unknown, title: unknown, body: unknown): boolean {
    const now = readClock(this.now)
    if (now === null || !isPluginId(pluginId)) return false
    const name = normalizeLocalizedName(pluginName)
    const safeTitle = normalizePresentationMessage(title)
    const safeBody = normalizePresentationMessage(body)
    if (!name || !safeTitle || safeTitle.length > 60 || !safeBody || safeBody.length > 240) return false
    const expiresAt = now + PLUGIN_FEED_DEFAULT_TTL_MS
    if (!Number.isSafeInteger(expiresAt)) return false
    let id: unknown
    try { id = this.createId() } catch { return false }
    if (!isSafeItemId(id) || this.center.has(id)) return false
    this.center.add({
      id,
      pluginId,
      pluginName: name,
      title: safeTitle,
      body: safeBody,
      priority: 'normal',
      createdAt: now,
      expiresAt,
    })
    return true
  }

  // Shares the same budget with non-feed RPCs such as reactions.
  consumeRateLimit(pluginId: string): PluginFeedRateResult {
    const now = readClock(this.now)
    if (now === null || !isPluginId(pluginId)) return { allowed: false, error: 'disabled' }
    const global = this.readGlobalState()
    const plugin = this.readPluginState(pluginId)
    if (!global || !plugin || !global.pluginsEnabled || global.dndEnabled || !plugin.enabled) {
      return { allowed: false, error: 'disabled' }
    }
    const retryAfterMs = this.admission.retryAfter(pluginId, plugin.rateLimitPer10Min, global.rateLimitPer10Min, now)
    if (retryAfterMs !== null) return { allowed: false, error: 'rate_limited', retryAfterMs }
    this.admission.record(pluginId, now)
    return { allowed: true }
  }

  onVisibilityChanged(): void {
    const now = readClock(this.now)
    if (now !== null) this.observeVisibility(now)
  }

  complete(itemId: unknown): boolean {
    const now = readClock(this.now)
    if (now === null || typeof itemId !== 'string') return false
    this.observeVisibility(now)
    const previousActiveId = this.activeId
    this.discardExpiredQueue(now)
    if (previousActiveId && !this.activeId) this.emitNext(now)
    if (!this.activeId || itemId !== this.activeId) return false
    const current = this.queue.peek()
    if (!current || current.id !== itemId) return false
    this.queue.shift()
    this.activeId = null
    this.emitNext(now)
    return true
  }

  getQueueDepth(): number {
    const now = readClock(this.now)
    if (now !== null) {
      const previousActiveId = this.activeId
      this.discardExpiredQueue(now)
      if (previousActiveId && !this.activeId) this.emitNext(now)
    }
    return this.queue.length
  }

  listNotifications(pluginId?: string): PluginFeedNotification[] {
    return this.center.list(pluginId)
  }

  markRead(itemId: unknown): boolean {
    return this.center.markRead(itemId)
  }

  markAllRead(pluginId?: string): number {
    return this.center.markAllRead(pluginId)
  }

  /** 忘掉限流與去重的紀錄；鈴鐺裡的通知不動。 */
  clearPlugin(pluginId: string): void {
    this.admission.clearPlugin(pluginId)
  }

  clear(pluginId?: string): number {
    return this.center.clear(pluginId)
  }

  unreadCount(pluginId?: string): number {
    return this.center.unreadCount(pluginId)
  }

  private readVisibility(): boolean {
    try { return this.isPetVisible() === true } catch { return false }
  }

  private readGlobalState(): Required<PluginFeedGlobalState> | null {
    try {
      const state = this.getGlobalState()
      if (!isRecord(state) || typeof state.pluginsEnabled !== 'boolean' || typeof state.dndEnabled !== 'boolean') return null
      const rate = safeRateLimit(state.rateLimitPer10Min, PLUGIN_RESOURCE_BOUNDS.globalFeedPer10Min)
      if (rate === null) return null
      return { pluginsEnabled: state.pluginsEnabled, dndEnabled: state.dndEnabled, rateLimitPer10Min: rate }
    } catch {
      return null
    }
  }

  private readPluginState(pluginId: string): Required<PluginFeedPluginState> | null {
    try {
      const state = this.getPluginState(pluginId)
      if (!isRecord(state) || typeof state.enabled !== 'boolean' || typeof state.muted !== 'boolean') return null
      const name = normalizeLocalizedName(state.name)
      const rate = safeRateLimit(state.rateLimitPer10Min, PLUGIN_RATE_BOUNDS)
      if (!name || rate === null) return null
      const targetPetId = state.targetPetId === undefined ? null : state.targetPetId
      if (targetPetId !== null && !isValidPetId(targetPetId, 64)) return null
      return { enabled: state.enabled, muted: state.muted, targetPetId, rateLimitPer10Min: rate, name }
    } catch {
      return null
    }
  }

  private createFeedItem(
    pluginId: string,
    pluginName: PluginLocalizedText,
    targetPetId: string | null,
    input: NormalizedFeedInput,
    now: number,
  ): PluginFeedItem | null {
    const expiresAt = now + input.ttlMs
    if (!Number.isSafeInteger(expiresAt)) return null
    let id: unknown
    try { id = this.createId() } catch { return null }
    if (!isSafeItemId(id) || this.center.has(id)) return null
    return {
      id,
      pluginId,
      ...(targetPetId ? { targetPetId } : {}),
      pluginName,
      ...(input.icon ? { iconUrl: input.icon } : {}),
      title: input.title,
      body: input.body,
      ...(input.link ? { link: input.link } : {}),
      priority: input.priority,
      createdAt: now,
      expiresAt,
    }
  }

  private discardExpiredQueue(now: number): void {
    for (const item of this.queue.values()) {
      if (item && item.expiresAt <= now) {
        if (item.id === this.activeId) this.activeId = null
        this.queue.remove(item.id)
      }
    }
  }

  private canDisplay(pluginId: string): boolean {
    const global = this.readGlobalState()
    const plugin = this.readPluginState(pluginId)
    return Boolean(global?.pluginsEnabled && !global.dndEnabled && plugin?.enabled && !plugin.muted && this.readVisibility())
  }

  private observeVisibility(now: number): void {
    const visible = this.readVisibility()
    if (this.lastVisibility === null) {
      this.lastVisibility = visible
      return
    }
    if (this.lastVisibility === visible) return

    if (this.lastVisibility && !visible) {
      const latestPending = this.queue.last()
      this.hiddenLatest = latestPending ? { item: cloneFeedItem(latestPending.item), ttlMs: latestPending.ttlMs } : null
      if (latestPending) this.center.markUnread(latestPending.item.id)
      this.queue.clear()
      this.activeId = null
    } else if (!this.lastVisibility && visible) {
      const latest = this.hiddenLatest
      this.hiddenLatest = null
      const expiresAt = latest ? now + latest.ttlMs : Number.NaN
      if (latest && Number.isSafeInteger(expiresAt) && this.canDisplay(latest.item.pluginId)) {
        this.queue.push({ ...latest.item, expiresAt }, latest.ttlMs)
        this.emitNext(now)
      }
    }
    this.lastVisibility = visible
  }

  private emitNext(now: number): void {
    if (this.activeId || !this.readVisibility()) return
    this.discardExpiredQueue(now)
    while (this.queue.length > 0) {
      const item = this.queue.peek()
      if (!item) return
      if (!this.canDisplay(item.pluginId)) {
        this.queue.shift()
        continue
      }
      this.activeId = item.id
      try {
        this.emitItem(cloneFeedItem(item))
        this.center.markShown(item.id)
        return
      } catch {
        this.activeId = null
        this.queue.shift()
      }
    }
  }
}
