import type { QuotaReadings } from '../quota/readings.ts'
import type { IpcGroupHandlers } from './register.ts'

export function createQuotaIpc(readings: QuotaReadings): IpcGroupHandlers<'quota'> {
  return {
    getQuotaUsage: (_context, force) => readings.read(force === true),
  }
}
