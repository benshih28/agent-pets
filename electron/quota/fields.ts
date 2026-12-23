import type { QuotaWindow } from '#shared/types/quota.ts'

export const MAX_WINDOWS_PER_PROVIDER = 32
export const MAX_DISPLAY_TEXT_LENGTH = 96

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

// 服務回應與憑證檔的數字欄位有時是字串（例如 "18000"）；與 shared/utils/number.ts 只收 number 的 finiteNumber 刻意不同。
export function coercedFiniteNumber(value: unknown): number | undefined {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : undefined
}

// An over-quota reading (e.g. 105%) shows as exhausted, not missing.
export function clampedUsage(value: unknown): Pick<QuotaWindow, 'usedPercent' | 'remainingPercent' | 'overage'> | null {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(numeric)) return null
  const used = Math.min(100, Math.max(0, numeric))
  return {
    usedPercent: used,
    remainingPercent: 100 - used,
    ...(numeric > 100 ? { overage: true } : {}),
  }
}

export function cleanPlan(value: unknown): string | undefined {
  const plan = nonEmptyString(value)
  if (!plan) return undefined
  return plan
    .replace(/^chatgpt[_-]?/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
    .slice(0, MAX_DISPLAY_TEXT_LENGTH)
}

export function displayString(value: unknown, fallback: string): string {
  return (nonEmptyString(value) || fallback).slice(0, MAX_DISPLAY_TEXT_LENGTH)
}
