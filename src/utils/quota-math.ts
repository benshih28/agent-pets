export type QuotaTone = 'healthy' | 'warn' | 'critical'

export const QUOTA_PROGRESS_TONE = { healthy: 'success', warn: 'warn', critical: 'error' } as const satisfies Record<QuotaTone, string>

export type ResetCountdown =
  | { kind: 'unavailable' }
  | { kind: 'soon' }
  | { kind: 'minutes'; minutes: number }
  | { kind: 'hours'; hours: number; minutes: number }
  | { kind: 'days'; days: number; hours: number }

export function quotaTone(remainingPercent: number): QuotaTone {
  if (!Number.isFinite(remainingPercent)) return 'healthy'
  if (remainingPercent < 10) return 'critical'
  if (remainingPercent <= 30) return 'warn'
  return 'healthy'
}

// Rounds UP so "59.6 minutes" never reads as "1 hour 0 minutes" early and a live reading never shows "now" while seconds remain.
export function resetCountdown(resetIso: string | undefined, nowMs: number): ResetCountdown {
  if (!resetIso) return { kind: 'unavailable' }
  const reset = Date.parse(resetIso)
  if (!Number.isFinite(reset)) return { kind: 'unavailable' }
  const remainingMs = reset - nowMs
  if (remainingMs < 60_000) return { kind: 'soon' }
  const totalMinutes = Math.ceil(remainingMs / 60_000)
  if (totalMinutes < 60) return { kind: 'minutes', minutes: totalMinutes }
  const hours = Math.floor(totalMinutes / 60)
  if (hours < 24) return { kind: 'hours', hours, minutes: totalMinutes % 60 }
  return { kind: 'days', days: Math.floor(hours / 24), hours: hours % 24 }
}

export type QuotaFreshness = 'fresh' | 'stale'

export const QUOTA_STALE_AFTER_MS = 5 * 60_000

export function quotaFreshness(fetchedAtMs: number | null | undefined, nowMs: number): QuotaFreshness {
  if (!fetchedAtMs || !Number.isFinite(fetchedAtMs)) return 'stale'
  return nowMs - fetchedAtMs > QUOTA_STALE_AFTER_MS ? 'stale' : 'fresh'
}

export type RelativeAge =
  | { kind: 'now' }
  | { kind: 'minutes'; minutes: number }
  | { kind: 'hours'; hours: number }
  | { kind: 'days'; days: number }

export function relativeAge(pastMs: number, nowMs: number): RelativeAge {
  const diff = Math.max(0, nowMs - pastMs)
  if (diff < 60_000) return { kind: 'now' }
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 60) return { kind: 'minutes', minutes }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return { kind: 'hours', hours }
  return { kind: 'days', days: Math.floor(hours / 24) }
}
