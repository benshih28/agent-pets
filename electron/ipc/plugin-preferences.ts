import type { PluginOperations } from '../main/plugin-operations.ts'
import { isPluginPanelPluginId, isPluginPanelPreferencePatch } from '../plugin-panel-validation.ts'
import type { IpcGroupHandlers } from './register.ts'

export interface PluginPreferencesIpcDependencies {
  plugins: Pick<PluginOperations, 'updateGlobal' | 'updatePlugin'>
  checkCatalogIfDue(): void
}

export function createPluginPreferencesIpc(deps: PluginPreferencesIpcDependencies): IpcGroupHandlers<'pluginPreferences'> {
  return {
    setPluginGlobalPreferences: async (_context, patch) => {
      if (!isPluginPanelPreferencePatch(patch)) return { ok: false, error: 'invalid_request' }
      const result = await deps.plugins.updateGlobal(patch)
      if (result.ok && result.value.dailyUpdateCheck) deps.checkCatalogIfDue()
      return result
    },

    setPluginInstancePreferences: async (_context, pluginId, patch) => {
      if (!isPluginPanelPluginId(pluginId) || !isPluginPanelPreferencePatch(patch)) return { ok: false, error: 'invalid_request' }
      return deps.plugins.updatePlugin(pluginId, patch)
    },
  }
}
