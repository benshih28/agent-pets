import { createFixedWindow } from '../fixed-window.ts'
import type { LocalServerHealthSnapshot, LocalServerId } from '#shared/types/reliability.ts'
import type { SessionSnapshotEntry } from '../main/session-snapshot.ts'
import type { IpcGroupHandlers } from './register.ts'

export interface ReliabilityIpcDependencies {
  reportRendererError(report: { message: string; stack?: string; kind: 'vue' | 'unhandledrejection' | 'error'; window: 'pet' | 'panel' }): void
  reloadRenderers(): void
  getServerHealth(): LocalServerHealthSnapshot
  retryServer(id?: LocalServerId): void
  getSessionSnapshot(): SessionSnapshotEntry[]
  exportDiagnostics(): Promise<{ ok: boolean; canceled?: boolean }>
}

const SERVER_IDS: readonly LocalServerId[] = ['event', 'permission', 'presentation']

const MAX_REPORT_MESSAGE = 500
const MAX_REPORT_STACK = 2_000
const MAX_REPORTS_PER_MINUTE = 20
const REPORT_KINDS = ['vue', 'unhandledrejection', 'error'] as const

export function createReliabilityIpc(deps: ReliabilityIpcDependencies): IpcGroupHandlers<'reliability'> {
  const reports = createFixedWindow(MAX_REPORTS_PER_MINUTE, 60_000)

  return {
    reportRendererError: ({ sender }, payload) => {
      if (!reports.admit(Date.now())) return
      if (!payload || typeof payload !== 'object') return
      const { message, stack, kind } = payload as { message?: unknown; stack?: unknown; kind?: unknown }
      if (typeof message !== 'string') return
      deps.reportRendererError({
        message: message.slice(0, MAX_REPORT_MESSAGE),
        stack: typeof stack === 'string' ? stack.slice(0, MAX_REPORT_STACK) : undefined,
        kind: REPORT_KINDS.includes(kind as typeof REPORT_KINDS[number]) ? kind as typeof REPORT_KINDS[number] : 'error',
        window: sender,
      })
    },

    reloadRenderer: () => {
      deps.reloadRenderers()
    },

    getServerHealth: () => {
      return deps.getServerHealth()
    },

    getSessionSnapshot: () => {
      return deps.getSessionSnapshot()
    },

    exportDiagnostics: async () => {
      try {
        return await deps.exportDiagnostics()
      } catch {
        return { ok: false }
      }
    },

    retryServerHealth: (_context, id) => {
      deps.retryServer(SERVER_IDS.includes(id as LocalServerId) ? id as LocalServerId : undefined)
      return deps.getServerHealth()
    },
  }
}
