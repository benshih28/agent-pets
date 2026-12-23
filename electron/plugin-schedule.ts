import { CodedError } from './coded-error.ts'
import { PLUGIN_RESOURCE_BOUNDS } from '#shared/types/plugin-resources.ts'

export const PLUGIN_SCHEDULE_MIN_SECONDS = PLUGIN_RESOURCE_BOUNDS.scheduleMinIntervalSeconds.min
export const PLUGIN_SCHEDULE_MAX_SECONDS = PLUGIN_RESOURCE_BOUNDS.scheduleMinIntervalSeconds.max
export const PLUGIN_SCHEDULE_MAX_REQUEST_SECONDS = Math.floor(2_147_483_647 / 1_000)

export function effectivePluginScheduleMinimum(manifestMinimum: unknown, preferenceMinimum: unknown): number {
  if (!isValidInterval(manifestMinimum) || !isValidInterval(preferenceMinimum)) throw new CodedError('schedule_invalid')
  return Math.max(manifestMinimum, preferenceMinimum)
}

export function effectivePluginScheduleInterval(requestedSeconds: unknown, minimumSeconds: unknown): number {
  if (typeof requestedSeconds !== 'number' || !Number.isFinite(requestedSeconds) || requestedSeconds <= 0
    || requestedSeconds > PLUGIN_SCHEDULE_MAX_REQUEST_SECONDS || !isValidInterval(minimumSeconds)) {
    throw new CodedError('schedule_invalid')
  }
  return Math.max(minimumSeconds, Math.ceil(requestedSeconds))
}

function isValidInterval(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
    && value >= PLUGIN_SCHEDULE_MIN_SECONDS && value <= PLUGIN_SCHEDULE_MAX_SECONDS
}
