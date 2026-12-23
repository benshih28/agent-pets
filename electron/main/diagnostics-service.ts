import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { buildDiagnosticsReport, registerDiagnosticsSection, type DiagnosticsInput, type DiagnosticsSection } from '../diagnostics/report.ts'
import type { NativeDialogs } from './native-dialogs.ts'
import type { WindowPair } from './window-pair.ts'

export interface DiagnosticsServiceDeps {
  app(): DiagnosticsInput['app']
  documentsDirectory(): string
  readRecentLog(maxLines: number): string[]
  dialogs: Pick<NativeDialogs, 'showSaveDialog'>
  windows: Pick<WindowPair, 'panel'>
  now?: () => number
}

/** 使用者主動匯出的診斷檔；各服務只能登記不含敏感內容的計數與狀態。 */
export function createDiagnosticsService(deps: DiagnosticsServiceDeps) {
  const now = deps.now ?? (() => Date.now())

  return {
    register: (sections: Record<string, DiagnosticsSection>): void => {
      for (const [name, producer] of Object.entries(sections)) registerDiagnosticsSection(name, producer)
    },
    exportReport: async (): Promise<{ ok: boolean; canceled?: boolean }> => {
      const generatedAt = now()
      const report = buildDiagnosticsReport({ app: deps.app(), recentLogLines: deps.readRecentLog(300), generatedAt })
      const result = await deps.dialogs.showSaveDialog(deps.windows.panel(), {
        defaultPath: join(deps.documentsDirectory(), `agent-pets-diagnostics-${new Date(generatedAt).toISOString().slice(0, 10)}.json`),
        filters: [{ name: 'JSON', extensions: ['json'] }],
      })
      if (result.canceled || !result.filePath) return { ok: false, canceled: true }
      await fs.writeFile(result.filePath, report, { encoding: 'utf8', mode: 0o600 })
      return { ok: true }
    },
  }
}
