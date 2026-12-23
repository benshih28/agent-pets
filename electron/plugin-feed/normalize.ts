// 插件給的通知內容與偏好值的正規化；不符就回失敗，不猜測。
import { isWithinBounds, type PluginResourceBounds } from '#shared/types/plugin-resources.ts'
import type { PluginLocalizedText } from '#shared/types/plugin.ts'
import type { PluginErrorCode } from '#shared/types/plugin-errors.ts'
import { isRecord } from '#shared/utils/value-guards.ts'
import { isValidPluginNetworkHost } from '../plugin-manifest.ts'
import { normalizePresentationMessage } from '../presentation-controller.ts'
import type { PluginFeedControllerOptions } from './types.ts'
import { hasControlCharacter } from '#shared/utils/plain-text.ts'

export const PLUGIN_FEED_DEFAULT_TTL_MS = 6_000

export interface NormalizedFeedInput {
  title: string
  body: string
  link?: string
  icon?: string
  priority: 'low' | 'normal'
  ttlMs: number
  dedupeKey?: string
}

type FeedInputResult =
  | { ok: true; value: NormalizedFeedInput }
  | { ok: false; error: Extract<PluginErrorCode, 'invalid_request' | 'host_not_allowed'> }

const ICON_FORBIDDEN = /[\u0000-\u001f\u007f<>:"|?*%]/
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

export function normalizeLocalizedName(value: unknown): PluginLocalizedText | null {
  if (!isRecord(value)) return null
  const zhTW = normalizePresentationMessage(value['zh-TW'])
  const enUS = normalizePresentationMessage(value['en-US'])
  if (!zhTW || !enUS || zhTW.length > 48 || enUS.length > 48) return null
  return { 'zh-TW': zhTW, 'en-US': enUS }
}

function normalizeIconPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return null
  const normalized = value.normalize('NFC')
  if (normalized.startsWith('/') || normalized.includes('\\') || ICON_FORBIDDEN.test(normalized)) return null
  const segments = normalized.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..'
    || /[. ]$/.test(segment)
    || WINDOWS_DEVICE_NAME.test((segment.split('.')[0] ?? '').replace(/[. ]+$/, '')))) return null
  const extension = normalized.slice(normalized.lastIndexOf('.')).toLowerCase()
  if (extension !== '.png' && extension !== '.webp') return null
  return normalized
}

function normalizeIconUrl(value: unknown, pluginId: string): string | null {
  if (typeof value !== 'string' || value.length > 512) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'agent-pets:' || url.hostname !== 'plugin'
      || url.username || url.password || url.port || url.search || url.hash
      || !url.pathname.startsWith(`/${pluginId}/`)) return null
    const decodedPath = decodeURIComponent(url.pathname)
    if (!decodedPath.startsWith(`/${pluginId}/`)) return null
    const relativePath = decodedPath.slice(pluginId.length + 2)
    if (!normalizeIconPath(relativePath)) return null
    return url.href
  } catch {
    return null
  }
}

function normalizeDedupeKey(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || hasControlCharacter(value)) return null
  const normalized = value.normalize('NFKC').trim()
  return normalized.length > 0 && normalized.length <= 128 ? normalized : null
}

function normalizeLink(
  value: unknown,
  pluginId: string,
  isLinkHostAllowed: PluginFeedControllerOptions['isLinkHostAllowed'],
): { ok: true; value: string } | { ok: false; error: 'invalid_request' | 'host_not_allowed' } {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2_048
    || /[\u0000-\u0020\u007f]/.test(value)) return { ok: false, error: 'invalid_request' }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return { ok: false, error: 'invalid_request' }
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || !isValidPluginNetworkHost(host, false)) return { ok: false, error: 'host_not_allowed' }
  try {
    if (!isLinkHostAllowed(pluginId, host)) return { ok: false, error: 'host_not_allowed' }
  } catch {
    return { ok: false, error: 'host_not_allowed' }
  }
  const normalized = url.href
  return normalized.length <= 2_048
    ? { ok: true, value: normalized }
    : { ok: false, error: 'invalid_request' }
}

export function normalizeFeedInput(
  pluginId: string,
  input: unknown,
  isLinkHostAllowed: PluginFeedControllerOptions['isLinkHostAllowed'],
  resolveIconUrl?: PluginFeedControllerOptions['resolveIconUrl'],
): FeedInputResult {
  if (!isRecord(input)) return { ok: false, error: 'invalid_request' }
  const allowedKeys = new Set(['title', 'body', 'link', 'icon', 'priority', 'ttlMs', 'dedupeKey'])
  if (Object.keys(input).some(key => !allowedKeys.has(key))) return { ok: false, error: 'invalid_request' }

  const title = normalizePresentationMessage(input.title)
  const body = normalizePresentationMessage(input.body)
  if (!title || title.length > 60 || !body || body.length > 240) return { ok: false, error: 'invalid_request' }

  const priority = input.priority === undefined ? 'normal' : input.priority
  if (priority !== 'normal' && priority !== 'low') return { ok: false, error: 'invalid_request' }
  const ttlMs = input.ttlMs === undefined ? PLUGIN_FEED_DEFAULT_TTL_MS : input.ttlMs
  if (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 15_000) {
    return { ok: false, error: 'invalid_request' }
  }

  let link: string | undefined
  if (input.link !== undefined) {
    const normalized = normalizeLink(input.link, pluginId, isLinkHostAllowed)
    if (!normalized.ok) return normalized
    link = normalized.value
  }

  let icon: string | undefined
  if (input.icon !== undefined) {
    icon = normalizeIconPath(input.icon) ?? undefined
    if (!icon) return { ok: false, error: 'invalid_request' }
    if (resolveIconUrl) {
      let resolved: unknown
      try { resolved = resolveIconUrl(pluginId, icon) } catch { return { ok: false, error: 'invalid_request' } }
      if (resolved === null) return { ok: false, error: 'invalid_request' }
      icon = normalizeIconUrl(resolved, pluginId) ?? undefined
      if (!icon) return { ok: false, error: 'invalid_request' }
    } else {
      return { ok: false, error: 'invalid_request' }
    }
  }

  let dedupeKey: string | undefined
  if (input.dedupeKey !== undefined) {
    dedupeKey = normalizeDedupeKey(input.dedupeKey) ?? undefined
    if (!dedupeKey) return { ok: false, error: 'invalid_request' }
  }

  return {
    ok: true,
    value: {
      title,
      body,
      ...(link ? { link } : {}),
      ...(icon ? { icon } : {}),
      priority,
      ttlMs,
      ...(dedupeKey ? { dedupeKey } : {}),
    },
  }
}

export function safeRateLimit(value: unknown, bounds: PluginResourceBounds): number | null {
  const limit = value === undefined ? bounds.default : value
  return isWithinBounds(limit, bounds) ? limit : null
}
