import type { BrowserWindow } from 'electron'
import type { HistoryStore } from '../history.ts'
import { broadcast } from './emit.ts'
import { IPC } from '#shared/ipc/contract.ts'
import type { QuotaUsageResult } from '#shared/types/quota.ts'
import type { IpcGroupHandlers } from './register.ts'

export interface QuotaIpcDependencies {
  getQuotaUsage(force: boolean): Promise<QuotaUsageResult>
  getHistoryStore(): Pick<HistoryStore, 'recordQuotaSnapshot'> | null
  broadcastHistoryUpdated(): void
  getWindows(): ReadonlyArray<BrowserWindow | null>
  logError(message: string, error: unknown): void
}

export function createQuotaIpc(deps: QuotaIpcDependencies): IpcGroupHandlers<'quota'> {
  return {
    getQuotaUsage: async (_context, force) => {
      const usage = await deps.getQuotaUsage(force === true)
      try {
        if (deps.getHistoryStore()?.recordQuotaSnapshot(usage)) deps.broadcastHistoryUpdated()
      } catch (error) {
        deps.logError('History quota snapshot failed', error)
      }
      broadcast(deps.getWindows(), IPC.quota.onQuotaUsageUpdated, usage)
      return usage
    },
  }
}
