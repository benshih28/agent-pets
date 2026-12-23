import { DAY_MS } from '#shared/utils/time.ts'
import { asRecord } from '#shared/utils/value-guards.ts'
import { QuotaDisplayError } from './errors.ts'
import { clampedUsage, MAX_DISPLAY_TEXT_LENGTH, MAX_WINDOWS_PER_PROVIDER, nonEmptyString } from './fields.ts'
import type { QuotaWindow } from '#shared/types/quota.ts'

const CLAUDE_USAGE_LINE = /^Current (session|week(?: \(([^)]+)\))?):\s*([0-9.]+)% used(?:\s*·\s*resets (.+))?$/
export const CLAUDE_SIGN_IN_LAPSED = /\b(401|403)\b|not (logged|signed) in|signed out|log ?in again|re-?authenticate|sign-in (has )?expired|(oauth|session|token) (has )?expired|could not be refreshed|unauthorized|forbidden|authentication (failed|required)|invalid (access )?token|invalid api key|run \/login/i
// Without a subscription sign-in, /usage prints only the session's cost summary.
const CLAUDE_COST_SUMMARY = /^Total cost:/m
const CLAUDE_NOT_SIGNED_IN = 'Claude Code CLI is not signed in to a subscription. Run `claude` in a terminal and sign in with /login.'
const CLAUDE_RESET_TIME = /^(?:([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2})(?:,\s*(\d{4}))?(?:,\s*|\s+at\s+))?(\d{1,2})(?::(\d{2}))?\s*([ap]m)$/i
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const HOUR_MS = 60 * 60_000
const SESSION_MINUTES = 5 * 60
const WEEK_MINUTES = 7 * 24 * 60

/** 長度寫在欄位名稱裡；沒寫的別名就不知道。 */
function windowMinutesOf(key: string): number | undefined {
  if (key.startsWith('five_hour')) return SESSION_MINUTES
  return key.startsWith('seven_day') ? WEEK_MINUTES : undefined
}

function mapClaudeWindow(id: string, label: string, raw: unknown, windowMinutes: number | undefined): QuotaWindow | null {
  const window = asRecord(raw)
  const usage = clampedUsage(window?.utilization ?? window?.percent)
  if (!window || usage === null) return null
  const resetValue = nonEmptyString(window.resets_at)
  const resetMillis = resetValue ? Date.parse(resetValue) : NaN
  return {
    id,
    label,
    ...usage,
    ...(Number.isFinite(resetMillis) ? { resetsAt: new Date(resetMillis).toISOString() } : {}),
    ...(windowMinutes ? { windowMinutes } : {}),
  }
}

export function parseClaudeUsage(body: Record<string, unknown>): QuotaWindow[] {
  const windows: QuotaWindow[] = []
  const definitions: Array<[string, string, string[]]> = [
    ['session', 'Session', ['five_hour']],
    ['weekly', 'Weekly', ['seven_day']],
    ['oauth-apps', 'OAuth Apps', ['seven_day_oauth_apps']],
    ['sonnet', 'Sonnet', ['seven_day_sonnet']],
    ['opus', 'Opus', ['seven_day_opus']],
    ['design', 'Designs', ['seven_day_design', 'seven_day_claude_design', 'claude_design', 'design', 'seven_day_omelette', 'omelette']],
    ['routines', 'Daily Routines', ['seven_day_routines', 'seven_day_claude_routines', 'claude_routines', 'routines', 'routine', 'seven_day_cowork', 'cowork']],
  ]
  for (const [id, label, keys] of definitions) {
    for (const key of keys) {
      const mapped = mapClaudeWindow(id, label, body[key], windowMinutesOf(key))
      if (mapped) {
        windows.push(mapped)
        break
      }
    }
  }
  if (Array.isArray(body.limits)) {
    const existingLabels = new Set(windows.map((window) => window.label.toLowerCase()))
    for (let index = 0; index < body.limits.length; index += 1) {
      if (windows.length >= MAX_WINDOWS_PER_PROVIDER) break
      const raw: unknown = body.limits[index]
      const limit = asRecord(raw)
      if (limit?.group !== 'weekly' || limit?.kind !== 'weekly_scoped') continue
      const scope = asRecord(limit?.scope)
      const model = asRecord(scope?.model)
      const displayName = nonEmptyString(model?.display_name)?.slice(0, MAX_DISPLAY_TEXT_LENGTH)
      if (!displayName || /(^|[-_ ])all[-_ ]models$/i.test(displayName)) continue
      const { label } = claudeScopeWindow(displayName)
      if (existingLabels.has(displayName.toLowerCase()) || existingLabels.has(label.toLowerCase())) continue
      const mapped = mapClaudeWindow(`limit-${index}`, label, limit, WEEK_MINUTES)
      if (mapped) {
        windows.push(mapped)
        existingLabels.add(label.toLowerCase())
      }
    }
  }
  return windows.slice(0, MAX_WINDOWS_PER_PROVIDER)
}

function zoneOffsetMillis(utcMillis: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(utcMillis))
  const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value)
  const wall = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour') % 24, part('minute'), part('second'))
  return wall - Math.floor(utcMillis / 1000) * 1000
}

function zonedMillis(year: number, month: number, day: number, hour: number, minute: number, timeZone?: string): number {
  if (!timeZone) return new Date(year, month, day, hour, minute).getTime()
  const wall = Date.UTC(year, month, day, hour, minute)
  return wall - zoneOffsetMillis(wall - zoneOffsetMillis(wall, timeZone), timeZone)
}

function validTimeZone(value: string | undefined): string | undefined {
  if (!value) return undefined
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return value
  } catch {
    return undefined
  }
}

// A date without a year, or a time without a date, is the next one that ends a window of spanMs from now.
export function parseClaudeResetTime(raw: string, now: number, spanMs: number): string | undefined {
  const zoneMatch = raw.trim().match(/^(.*?)\s*\(([^)]+)\)$/)
  const timeZone = validTimeZone(zoneMatch?.[2]?.trim())
  const match = (zoneMatch ? zoneMatch[1] : raw.trim()).match(CLAUDE_RESET_TIME)
  if (!match) return undefined
  const [, monthName, dayText, yearText, hourText, minuteText, meridiem] = match
  const hour = (Number(hourText) % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0)
  const minute = Number(minuteText ?? 0)
  if (hour > 23 || minute > 59) return undefined
  const latest = now + spanMs + HOUR_MS
  const today = new Date(now + (timeZone ? zoneOffsetMillis(now, timeZone) : -new Date(now).getTimezoneOffset() * 60_000))
  const pick = (candidates: number[], earliest: number) =>
    candidates.find((value) => value > earliest && value <= latest)

  let resetMillis: number | undefined
  if (monthName) {
    const month = MONTHS.indexOf(monthName.toLowerCase())
    const day = Number(dayText)
    if (month < 0 || day < 1 || day > 31) return undefined
    const years = yearText
      ? [Number(yearText)]
      : [today.getUTCFullYear() - 1, today.getUTCFullYear(), today.getUTCFullYear() + 1]
    const candidates = years.map((year) => zonedMillis(year, month, day, hour, minute, timeZone))
    resetMillis = yearText ? candidates[0] : pick(candidates, now - DAY_MS)
  } else {
    resetMillis = pick([0, 1, 2].map((offset) => zonedMillis(
      today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + offset, hour, minute, timeZone,
    )), now)
  }
  return resetMillis !== undefined && Number.isFinite(resetMillis)
    ? new Date(resetMillis).toISOString()
    : undefined
}

function claudeScopeWindow(scope: string): Pick<QuotaWindow, 'id' | 'label'> {
  const displayName = scope.slice(0, MAX_DISPLAY_TEXT_LENGTH)
  const known = ['sonnet', 'opus', 'designs', 'daily routines'].includes(displayName.toLowerCase())
  return {
    id: known
      ? displayName.toLowerCase().replace(/\s+/g, '-')
      : `week-scope-${displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`,
    label: known ? displayName : `${displayName} only`,
  }
}

// A lapsed sign-in is reported instead of falling back.
export function parseClaudeCliUsage(text: string, now = Date.now()): QuotaWindow[] {
  const lines = text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').split(/\r?\n/).map((line) => line.trim())
  const windows: QuotaWindow[] = []
  for (const line of lines) {
    if (windows.length >= MAX_WINDOWS_PER_PROVIDER) break
    const match = line.match(CLAUDE_USAGE_LINE)
    const usage = clampedUsage(match?.[3])
    if (!match || usage === null) continue
    const scope = nonEmptyString(match[2])
    const isSession = match[1] === 'session'
    const identity = isSession
      ? { id: 'session', label: 'Session' }
      : !scope || /^all models$/i.test(scope)
        ? { id: 'weekly', label: 'Weekly' }
        : claudeScopeWindow(scope)
    if (windows.some((window) => window.label === identity.label)) continue
    const windowMinutes = isSession ? SESSION_MINUTES : WEEK_MINUTES
    const resetsAt = match[4]
      ? parseClaudeResetTime(match[4], now, windowMinutes * 60_000)
      : undefined
    windows.push({
      ...identity,
      ...usage,
      ...(resetsAt ? { resetsAt } : {}),
      windowMinutes,
    })
  }
  if (windows.length === 0 && lines.some((line) => CLAUDE_SIGN_IN_LAPSED.test(line))) {
    throw new QuotaDisplayError('expired', 'The existing Claude Code session expired. Re-authenticate in Claude Code.')
  }
  if (windows.length === 0 && CLAUDE_COST_SUMMARY.test(lines.join('\n'))) {
    throw new QuotaDisplayError('not-signed-in', CLAUDE_NOT_SIGNED_IN)
  }
  return windows
}
