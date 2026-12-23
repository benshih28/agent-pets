import { validatePluginPanelViewBounds } from '../plugin-panel-window.ts'
import { e2eFixtures } from '../e2e-fixtures.ts'
import { createPathPicker } from '../ipc/path-picker.ts'
import * as fs from 'node:fs'
import { readUserPanelThemeImportFile, writeUserPanelThemeExportFile } from '../panel-theme-user-store.ts'
import { readUserImageSource } from '../panel-theme-images.ts'
import { DEFAULT_PLUGIN_ISSUE_REPORT_URL } from '../plugin-report.ts'
import { shell } from 'electron'
import { locale, t } from '../i18n.ts'
import type { MainServices } from './services.ts'
import { createPluginFeedIpc } from '../ipc/plugin-feed.ts'
import { createPluginPanelUiIpc } from '../ipc/plugin-panel-ui.ts'
import { createPluginSettingsIpc } from '../ipc/plugin-settings.ts'
import { createPluginPreferencesIpc } from '../ipc/plugin-preferences.ts'
import { createPluginCatalogIpc } from '../ipc/plugin-catalog.ts'
import { createPluginInstallIpc } from '../ipc/plugin-install.ts'
import { createPanelThemeIpc } from '../ipc/panel-theme.ts'
import { createUserPanelThemeIpc } from '../ipc/panel-theme-user.ts'
import type { IpcHandlers } from '../ipc/register.ts'

type PluginGroups = 'pluginFeed' | 'pluginPanelView' | 'pluginSettings' | 'pluginPreferences' | 'pluginCatalog' | 'pluginInstall' | 'panelTheme' | 'userPanelTheme'

export function createPluginIpcHandlers(services: MainServices): Pick<IpcHandlers, PluginGroups> {
  const { windows, dialogs, presence, plugins, pluginCatalog: catalog } = services
  const { contexts } = plugins
  const paths = createPathPicker(dialogs, windows.panel)
  return {
    pluginFeed: createPluginFeedIpc({
      suite: plugins.suite,
      contexts,
      fallbackCopy: info => ({
        title: t('pluginSkinFallbackTitle'),
        body: t('pluginSkinFallbackBody', {
          plugin: info.pluginName[locale.value],
          skin: info.skinName[locale.value],
        }),
      }),
      openExternal: url => shell.openExternal(url),
    }),

    pluginPanelView: createPluginPanelUiIpc({
      getPluginPanelSnapshot: contexts.panelSnapshot,
      invokePluginCommand: (pluginId, commandId) => plugins.suite()?.commands.invoke(pluginId, commandId),
      openPluginPanelView: plugins.openPanelView,
      getPluginPanelContext: contexts.get,
      enabledPluginRoot: contexts.root,
      showPanelWindow: presence.showPanel,
      getPanelWindow: windows.panel,
      getPluginPanelViewController: () => plugins.suite()?.panelView ?? null,
      validateBounds: validatePluginPanelViewBounds,
    }),

    pluginSettings: createPluginSettingsIpc({
      getPluginContext: contexts.get,
      suite: plugins.suite,
      notifySettingsChanged: (pluginId, values) => plugins.suite()?.host.notifySettingsChanged(pluginId, values),
    }),

    pluginPreferences: createPluginPreferencesIpc({
      plugins,
      checkCatalogIfDue: catalog.checkIfDue,
    }),

    pluginCatalog: createPluginCatalogIpc({
      catalog,
      suite: plugins.suite,
      issueReportBaseUrl: () => e2eFixtures<{ pluginIssueReportBaseUrl: string }>()?.pluginIssueReportBaseUrl ?? DEFAULT_PLUGIN_ISSUE_REPORT_URL,
      openExternal: url => shell.openExternal(url),
    }),

    pluginInstall: createPluginInstallIpc({
      suite: plugins.suite,
      plugins,
      paths,
      translate: key => t(key),
      fs: fs.promises,
    }),

    panelTheme: createPanelThemeIpc({
      themes: () => plugins.suite()?.themes ?? null,
      paths,
      translate: key => t(key),
      readUserImage: readUserImageSource,
    }),

    userPanelTheme: createUserPanelThemeIpc({
      themes: () => plugins.suite()?.themes ?? null,
      paths,
      translate: key => t(key),
      readImportFile: readUserPanelThemeImportFile,
      writeExportFile: writeUserPanelThemeExportFile,
    }),
  }
}
