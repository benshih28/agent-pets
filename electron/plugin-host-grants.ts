import { coversHost } from '#shared/utils/plugin-hosts.ts'
import { normalizePlainText } from '#shared/utils/plain-text.ts'
import { readClock } from './read-clock.ts'
import { isValidPluginNetworkHost } from './plugin-manifest.ts'
import { KeyedLimiter } from './keyed-limiter.ts'
import { isPluginId } from '#shared/types/id-patterns.ts'
import type { PluginManifest } from '#shared/types/plugin.ts'

export const PLUGIN_HOST_REQUEST_LIMIT = 3
export const PLUGIN_HOST_REQUEST_WINDOW_MS = 10 * 60 * 1_000
export const PLUGIN_HOST_DENIAL_COOLDOWN_MS = 24 * 60 * 60 * 1_000

export type PluginHostGrantDecision =
  | { ok: true; host: string; alreadyGranted: true }
  | { ok: true; host: string; alreadyGranted: false; finish(granted: boolean): void }
  | { ok: false; error: 'invalid_request' | 'rate_limited' | 'denied' }

interface PluginHostGrantOptions {
  now?: () => number
}

export function normalizePluginHostRequest(value: unknown): string | null {
  return isValidPluginNetworkHost(value, false) ? value : null
}

// 使用者核准的動態網域只在 manifest 仍宣告 network.userGranted 時有效；否則更新後拿掉網路的版本會繼承舊網域，成為資料外送管道。
export function effectivePluginGrantedHosts(manifest: Pick<PluginManifest, 'permissions'>, storedHosts: readonly string[]): string[] {
  const network = manifest.permissions.network
  return [...(network?.hosts ?? []), ...(network?.userGranted ? storedHosts : [])]
}

export class PluginHostGrantController {
  private readonly now: () => number
  private readonly attempts = new KeyedLimiter(PLUGIN_HOST_REQUEST_WINDOW_MS, PLUGIN_HOST_REQUEST_LIMIT)
  private readonly deniedUntil = new Map<string, number>()
  private readonly pending = new Map<string, symbol>()

  constructor(options: PluginHostGrantOptions = {}) {
    this.now = options.now ?? Date.now
  }

  begin(pluginId: string, rawHost: unknown, rawReason: unknown, grantedHosts: readonly string[]): PluginHostGrantDecision {
    const host = normalizePluginHostRequest(rawHost)
    if (!isPluginId(pluginId) || !host || !sanitizePluginHostRequestReason(rawReason)) {
      return { ok: false, error: 'invalid_request' }
    }
    if (grantedHosts.some(item => coversHost(item.toLowerCase(), host))) return { ok: true, host, alreadyGranted: true }
    const now = readClock(this.now)
    if (now === null) return { ok: false, error: 'invalid_request' }
    const key = `${pluginId}\u0000${host}`
    const denied = this.deniedUntil.get(key)
    if (denied !== undefined && denied > now) return { ok: false, error: 'denied' }
    this.deniedUntil.delete(key)
    if (this.pending.has(key)) return { ok: false, error: 'rate_limited' }
    if (!this.attempts.consume(pluginId, now)) return { ok: false, error: 'rate_limited' }
    const request = Symbol(host)
    this.pending.set(key, request)
    return { ok: true, host, alreadyGranted: false, finish: granted => this.finish(key, request, granted) }
  }

  private finish(key: string, request: symbol, granted: boolean): void {
    // 期間清除過的話，這個答覆屬於上一次安裝。
    if (this.pending.get(key) !== request) return
    this.pending.delete(key)
    if (!granted) {
      const now = readClock(this.now)
      if (now !== null) this.deniedUntil.set(key, now + PLUGIN_HOST_DENIAL_COOLDOWN_MS)
    }
  }

  clearPlugin(pluginId: string): void {
    this.attempts.forget(pluginId)
    for (const key of this.deniedUntil.keys()) {
      if (key.startsWith(`${pluginId}\u0000`)) this.deniedUntil.delete(key)
    }
    for (const key of this.pending.keys()) {
      if (key.startsWith(`${pluginId}\u0000`)) this.pending.delete(key)
    }
  }
}

export function sanitizePluginHostRequestReason(value: unknown): string | null {
  return normalizePlainText(value, 120)
}
