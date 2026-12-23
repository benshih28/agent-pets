import type { PluginBroker } from '../plugin-broker.ts'
import type { PluginOperations } from '../main/plugin-operations.ts'
import type { PluginPreferencesStore } from '../plugin-preferences.ts'
import { PLUGIN_ARCHIVE_SKIN_MAX_BYTES, type PluginRegistry } from '../plugin-registry.ts'
import { isPluginPanelInstallConfirmation, isPluginPanelPluginId } from '../plugin-panel-validation.ts'
import { pickFailure, type PathPicker } from './path-picker.ts'
import type { IpcGroupHandlers } from './register.ts'

type InstallFileSystem = Pick<typeof import('node:fs/promises'), 'lstat' | 'readFile'>

export interface PluginInstallIpcDependencies {
  suite(): {
    registry: Pick<PluginRegistry, 'list' | 'planInstall' | 'planInstallDirectory'>
    preferences: Pick<PluginPreferencesStore, 'get'>
    broker: Pick<PluginBroker, 'listLogs' | 'listDiagnostics'>
  } | null
  plugins: Pick<PluginOperations, 'install' | 'remove'>
  paths: PathPicker
  translate(key: 'pluginNativePickerTitle' | 'pluginDeveloperFolderPickerTitle'): string
  fs: InstallFileSystem
}

export function createPluginInstallIpc(deps: PluginInstallIpcDependencies): IpcGroupHandlers<'pluginInstall'> {
  return {
    selectPluginArchive: async () => {
      const suite = deps.suite()
      if (!suite) return { ok: false, error: 'plugin_service_unavailable' }
      const picked = await deps.paths.open({
        title: deps.translate('pluginNativePickerTitle'),
        filters: [{ name: 'Agent Pets Plugins', extensions: ['agentpet-plugin'] }],
        properties: ['openFile'],
      })
      if (picked.status !== 'picked') return pickFailure(picked.status, 'plugin_action_failed')
      const archivePath = picked.path
      try {
        const stat = await deps.fs.lstat(archivePath)
        if (!stat.isFile() || stat.isSymbolicLink()) return { ok: false, error: 'invalid_archive' }
        if (stat.size > PLUGIN_ARCHIVE_SKIN_MAX_BYTES) return { ok: false, error: 'archive_too_large' }
        const archive = await deps.fs.readFile(archivePath)
        if (archive.length > PLUGIN_ARCHIVE_SKIN_MAX_BYTES) return { ok: false, error: 'archive_too_large' }
        const planned = suite.registry.planInstall(archive)
        return planned.ok ? { ok: true, value: planned.value } : { ok: false, error: planned.error }
      } catch {
        return { ok: false, error: 'invalid_archive' }
      }
    },

    selectPluginFolder: async () => {
      const suite = deps.suite()
      if (!suite) return { ok: false, error: 'plugin_service_unavailable' }
      if (suite.preferences.get().developerMode !== true) return { ok: false, error: 'not_permitted' }
      const picked = await deps.paths.open({
        title: deps.translate('pluginDeveloperFolderPickerTitle'),
        properties: ['openDirectory'],
      })
      if (picked.status !== 'picked') return pickFailure(picked.status, 'plugin_action_failed')
      try {
        const planned = await suite.registry.planInstallDirectory(picked.path)
        if (!planned.ok) {
          return { ok: false, error: planned.error, ...(planned.diagnostic ? { diagnostic: planned.diagnostic } : {}) }
        }
        return { ok: true, value: planned.value }
      } catch {
        return { ok: false, error: 'invalid_archive' }
      }
    },

    installPluginPlan: async (_context, token, acceptAdditionalPermissions, acceptSignatureChange) => {
      if (!isPluginPanelInstallConfirmation(token, acceptAdditionalPermissions, acceptSignatureChange)) {
        return { ok: false, error: 'invalid_request' }
      }
      return deps.plugins.install(token, {
        permissions: acceptAdditionalPermissions === true,
        signature: acceptSignatureChange === true,
      })
    },

    removeInstalledPlugin: async (_context, pluginId, keepData) => {
      if (!isPluginPanelPluginId(pluginId) || typeof keepData !== 'boolean') return { ok: false, error: 'invalid_request' }
      return deps.plugins.remove(pluginId, keepData)
    },

    getPluginDiagnostics: (_context, pluginId) => {
      const suite = deps.suite()
      if (!isPluginPanelPluginId(pluginId) || !suite?.registry.list().some(entry => entry.id === pluginId)) {
        return { ok: false, error: 'invalid_request' }
      }
      return {
        ok: true,
        value: { logs: suite.broker.listLogs(pluginId), diagnostics: suite.broker.listDiagnostics(pluginId) },
      }
    },
  }
}
