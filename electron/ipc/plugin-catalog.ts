import type { PluginCatalogService } from '../main/plugin-catalog-service.ts'
import type { PluginRegistry } from '../plugin-registry.ts'
import { buildPluginIssueReportUrl } from '../plugin-report.ts'
import { isPluginPanelPluginId } from '../plugin-panel-validation.ts'
import type { IpcGroupHandlers } from './register.ts'

export interface PluginCatalogIpcDependencies {
  catalog: Pick<PluginCatalogService, 'list' | 'planInstall' | 'isListed'>
  suite(): { registry: Pick<PluginRegistry, 'list'> } | null
  issueReportBaseUrl(): string
  openExternal(url: string): Promise<void>
}

export function createPluginCatalogIpc(deps: PluginCatalogIpcDependencies): IpcGroupHandlers<'pluginCatalog'> {
  return {
    listPluginCatalog: () => deps.catalog.list(),

    installPluginFromCatalog: async (_context, pluginId, version) => {
      if (!isPluginPanelPluginId(pluginId) || typeof version !== 'string' || version.length > 100) {
        return { ok: false, error: 'invalid_request' }
      }
      return deps.catalog.planInstall(pluginId, version)
    },

    reportInstalledPluginIssue: async (_context, pluginId) => {
      const suite = deps.suite()
      if (!suite) return { ok: false, error: 'plugin_service_unavailable' }
      if (!isPluginPanelPluginId(pluginId)) return { ok: false, error: 'invalid_request' }
      const installed = suite.registry.list().find(plugin => plugin.id === pluginId)
      if (!installed) return { ok: false, error: 'plugin_not_found' }
      let localInstall: boolean
      try { localInstall = !deps.catalog.isListed(installed.id) } catch { return { ok: false, error: 'preferences_unsafe' } }
      const url = buildPluginIssueReportUrl(deps.issueReportBaseUrl(), installed.id, installed.currentVersion, localInstall)
      if (!url) return { ok: false, error: 'report_unavailable' }
      try {
        await deps.openExternal(url)
        return { ok: true, value: { opened: true } }
      } catch {
        return { ok: false, error: 'plugin_action_failed' }
      }
    },
  }
}
