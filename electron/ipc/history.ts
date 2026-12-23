import * as path from 'node:path'
import type { BrowserWindow } from 'electron'
import type { HistoryStore } from '../history.ts'
import type { HistoryExportFormat, HistorySummary } from '#shared/types/history.ts'
import { t } from '../i18n.ts'
import { historyDaysToCsv, historyExportFileName } from '../history/export-files.ts'
import { isHistorySessionId, normalizeSessionQuery } from '../history/session-query.ts'
import type { IpcGroupHandlers } from './register.ts'
import { isProjectId } from '#shared/types/id-patterns.ts'

type HistoryExportDialogOptions = {
  title: string
  defaultPath: string
  filters: Array<{ name: string; extensions: string[] }>
}

const EXPORT_SCAN_WAIT_MS = 2_000

export interface HistoryIpcDependencies {
  getPanelWindow(): BrowserWindow | null
  getHistoryStore(): HistoryStore | null
  refreshLocalUsage(): Promise<void>
  currentHistorySummary(projectId?: string, rangeDays?: number): HistorySummary | null
  broadcastHistoryUpdated(): void
  onHistoryCleared(): void
  documentsPath(): string
  showSaveDialog(window: BrowserWindow | null, options: HistoryExportDialogOptions): Promise<{ canceled: boolean; filePath?: string }>
  writeJsonAtomic(filePath: string, value: unknown): void
  activePetId(): string
  writeTextFile(filePath: string, text: string): void
  revealPath(filePath: string): void
  growthExport(petId: string): unknown
}

export function createHistoryIpc(deps: HistoryIpcDependencies): IpcGroupHandlers<'history'> {
  let lastExportPath: string | null = null

  return {
    getHistorySummary: async (_context, projectId, rangeDays) => {
      // Never block the summary on a log scan: return stored aggregates; the throttled background scan pushes historyUpdated.
      void deps.refreshLocalUsage().catch(() => undefined)
      return deps.currentHistorySummary(
        typeof projectId === 'string' ? projectId : undefined,
        rangeDays === 30 || rangeDays === 90 ? rangeDays : 7,
      )
    },

    // Takes no input and never starts a log scan, so a historyUpdated refetch cannot schedule another scan (no feedback loop).
    getUsageBlocks: () => {
      const historyStore = deps.getHistoryStore()
      if (!historyStore) return []
      try {
        return historyStore.getUsageBlocks()
      } catch {
        return []
      }
    },

    // Session browser: read-only and metadata-only; the store re-validates the query, and neither handler starts a log scan, so a historyUpdated refetch cannot loop.
    listHistorySessions: (_context, query) => {
      const historyStore = deps.getHistoryStore()
      if (!historyStore) return { items: [], nextCursor: null }
      try {
        return historyStore.listSessions(deps.activePetId(), normalizeSessionQuery(query, Date.now()))
      } catch {
        return { items: [], nextCursor: null }
      }
    },

    getHistorySessionDetail: (_context, sessionId) => {
      const historyStore = deps.getHistoryStore()
      if (!historyStore || !isHistorySessionId(sessionId)) return null
      try {
        return historyStore.getSessionDetail(deps.activePetId(), sessionId)
      } catch {
        return null
      }
    },

    clearHistory: () => {
      const historyStore = deps.getHistoryStore()
      if (!historyStore) return { ok: false, error: 'unavailable' }
      try {
        historyStore.clear()
        deps.onHistoryCleared()
        deps.broadcastHistoryUpdated()
        return { ok: true }
      } catch {
        return { ok: false, error: 'unavailable' }
      }
    },

    exportHistory: async (_context, request) => {
      const historyStore = deps.getHistoryStore()
      if (!historyStore) return { ok: false, error: 'unavailable' }
      const input = request && typeof request === 'object' ? request as Record<string, unknown> : {}
      const format: HistoryExportFormat = input.format === 'csv' ? 'csv' : 'json'
      const rangeDays = input.rangeDays === 30 || input.rangeDays === 90 ? input.rangeDays : 7
      const projectId = isProjectId(input.projectId)
        ? input.projectId
        : undefined
      // Freshen local-log totals, but never let a slow scan hold the Save dialog.
      await Promise.race([
        deps.refreshLocalUsage().catch(() => undefined),
        new Promise(resolve => setTimeout(resolve, EXPORT_SCAN_WAIT_MS)),
      ])
      const petId = deps.activePetId()
      const exported = historyStore.getExport(petId, projectId, rangeDays, deps.growthExport(petId))
      const defaultName = historyExportFileName(format, rangeDays, exported.summary.localDate, projectId)
      const saveOptions = {
        title: t('growth.exportTitle'),
        defaultPath: path.join(deps.documentsPath(), defaultName),
        filters: format === 'csv'
          ? [{ name: 'CSV', extensions: ['csv'] }]
          : [{ name: 'JSON', extensions: ['json'] }],
      }
      const result = await deps.showSaveDialog(deps.getPanelWindow(), saveOptions)
      if (result.canceled || !result.filePath) return { ok: false, error: 'cancelled' }
      try {
        if (format === 'csv') deps.writeTextFile(result.filePath, historyDaysToCsv(exported.summary.days))
        else deps.writeJsonAtomic(result.filePath, exported)
        lastExportPath = result.filePath
        return { ok: true, path: result.filePath }
      } catch {
        return { ok: false, error: 'write_failed' }
      }
    },

    // Reveals only the file this session just exported; the renderer never supplies a path.
    revealHistoryExport: () => {
      if (!lastExportPath) return false
      deps.revealPath(lastExportPath)
      return true
    },
  }
}
