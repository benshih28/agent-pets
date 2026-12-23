import { createPathPicker } from '../ipc/path-picker.ts'
import * as fs from 'fs'
import { app, shell, Menu } from 'electron'
import { getQuotaUsage } from '../quota.ts'
import { writeJsonAtomic } from '../storage/json-file.ts'
import { locale, t } from '../i18n.ts'
import { hookScriptDeployPath } from '../integrations/paths.ts'
import { installIntegration, uninstallIntegration } from '../integrations/registry.ts'
import { ensureDirectoryWithin, writeFileWithin } from '../storage/contained-files.ts'
import { pruneCorruptCopies } from './db-recovery.ts'
import { agentConfigEnvReady } from '../agent-config-dirs.ts'
import { OnboardingStore } from '../onboarding-state.ts'
import { appUserDataPaths } from './app-user-data.ts'
import { relaunchApp } from '../relaunch.ts'
import { logMain } from '../diagnostics/main-log.ts'
import type { MainServices } from './services.ts'
import { createSessionJumpIpc } from '../ipc/session-jump.ts'
import { createReliabilityIpc } from '../ipc/reliability.ts'
import { createPetMotionIpc } from '../ipc/pet-motion.ts'
import { createPetContextMenuIpc } from '../ipc/pet-context-menu.ts'
import { createWindowControlsIpc } from '../ipc/window-controls.ts'
import { createDesktopIpc } from '../ipc/desktop.ts'
import { createAppUpdateIpc } from '../ipc/app-update.ts'
import { createProgressionIpc } from '../ipc/progression.ts'
import { createGrowthMaintenanceIpc } from '../ipc/growth-maintenance.ts'
import { createPermissionIpc } from '../ipc/permission.ts'
import { createAdapterIpc } from '../ipc/adapters.ts'
import { createQuotaIpc } from '../ipc/quota.ts'
import { createHistoryIpc } from '../ipc/history.ts'
import { createIntegrationIpc } from '../ipc/integrations.ts'
import { createProjectPetsIpc } from '../ipc/project-pets.ts'
import { createOnboardingIpc } from '../ipc/onboarding.ts'
import { createProjectMcpIpc } from '../ipc/project-mcp.ts'
import { createPetsIpc } from '../ipc/pets.ts'
import { createPetAssetIpc } from '../ipc/pet-assets.ts'
import type { IpcHandlers } from '../ipc/register.ts'
import { createPluginIpcHandlers } from './plugin-ipc-handlers.ts'

// Fixed pane URL; the renderer never supplies a target.
const MACOS_LOGIN_ITEMS_SETTINGS_URL = 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension'

/** 把服務接到契約表；漏掉任何一個成員都無法編譯。 */
export function createIpcHandlers(services: MainServices, options: { exit(code: number): void }): IpcHandlers {
  const { windows, dialogs, preferences, placement, presence, geometry, permission, plugins, growth, history, petCatalog } = services
  const onboardingStore = new OnboardingStore(appUserDataPaths().onboarding)
  const paths = createPathPicker(dialogs, () => windows.panel() ?? windows.pet())
  return {
    ...createPluginIpcHandlers(services),
    sessionJump: createSessionJumpIpc({
      runSessionJump: (action, key) => services.sessionJump.run(action, key),
    }),

    reliability: createReliabilityIpc({
      reportRendererError: report => {
        services.countRendererError()
        logMain('error', `renderer:${report.window}`, `${report.kind}: ${report.message}`, report.stack)
      },
      reloadRenderers: windows.reloadRenderers,
      getServerHealth: services.servers.snapshot,
      getSessionSnapshot: services.events.sessions,
      exportDiagnostics: services.diagnostics.exportReport,
      retryServer: services.servers.retry,
    }),

    petMotion: createPetMotionIpc(services.motion),

    petContextMenu: createPetContextMenuIpc({
      getPetWindow: windows.pet,
      actions: {
        isDndEnabled: () => preferences.current().dndEnabled,
        setDnd: enabled => { preferences.update({ dndEnabled: enabled }) },
        getPetMode: placement.mode,
        toggleMiniMode: placement.toggleMini,
        openPanel: () => presence.showPanel('restore'),
        openSettings: () => presence.showPanel('settings'),
        hidePet: presence.hidePet,
        quit: () => app.quit(),
      },
      labels: () => ({
        dnd: t('dnd'),
        miniMode: t('miniMode'),
        openPanel: t('openControlPanel'),
        openSettings: t('openSettings'),
        hidePet: t('hidePets'),
        quit: t('quit'),
      }),
      popup: (template, window) => { Menu.buildFromTemplate(template).popup({ window }) },
    }),

    windowControls: createWindowControlsIpc({
      getPetWindow: windows.pet,
      getDesktopPreferences: preferences.current,
      setPanelBlurLock: presence.setBlurLock,
      requestPanelMinimum: geometry.requestPanelMinimum,
      resetPanelSize: geometry.resetPanelSize,
      resizePet: services.motion.resize,
      setPetContentHeight: geometry.setPetContentHeight,
      hidePetWindow: presence.hidePet,
      togglePanel: presence.togglePanel,
      hidePanel: presence.hidePanel,
      quit: () => app.quit(),
      relaunch: () => relaunchApp(app),
      exit: options.exit,
      publishPresentationStatus: status => {
        services.presentation.setStatus(status)
        plugins.suite()?.agentStatus.update(status)
      },
    }),

    desktop: createDesktopIpc({
      adoptLegacySound: preferences.adoptLegacySound,
      updateDesktopPreferences: preferences.update,
      currentPowerSaveState: services.isOnBatteryPower,
      petModeState: placement.modeState,
      setPetWindowMode: placement.setMode,
      openLoginItemsSettings: async () => {
        if (process.platform !== 'darwin') return false
        try {
          await shell.openExternal(MACOS_LOGIN_ITEMS_SETTINGS_URL)
          return true
        } catch {
          return false
        }
      },
    }),

    appUpdate: createAppUpdateIpc(services.appUpdate),

    progression: createProgressionIpc({ growth }),

    growthMaintenance: createGrowthMaintenanceIpc({
      resetGrowth: growth.resetGrowth,
      runDbMaintenance: services.dbMaintenance.run,
    }),

    permission: createPermissionIpc({
      getPermissionBroker: permission.broker,
      listAudit: permission.listAudit,
      clearAudit: permission.clearAudit,
    }),

    adapters: createAdapterIpc({
      adapters: services.adapters,
    }),

    quota: createQuotaIpc({
      getQuotaUsage,
      getHistoryStore: history.store,
      broadcastHistoryUpdated: services.historyBroadcast.updated,
      getWindows: windows.all,
      logError: (message, error) => console.error(message, error),
    }),

    history: createHistoryIpc({
      getPanelWindow: windows.panel,
      getHistoryStore: history.store,
      refreshLocalUsage: history.refreshLocalUsage,
      currentHistorySummary: (projectId, rangeDays) => history.summary(growth.activePetId(), projectId, rangeDays),
      broadcastHistoryUpdated: services.historyBroadcast.updated,
      onHistoryCleared: () => pruneCorruptCopies(appUserDataPaths().history, 0),
      documentsPath: () => app.getPath('documents'),
      showSaveDialog: dialogs.showSaveDialog,
      writeJsonAtomic,
      writeTextFile: (filePath, text) => fs.writeFileSync(filePath, text, { encoding: 'utf8', mode: 0o600 }),
      revealPath: filePath => shell.showItemInFolder(filePath),
      growthExport: growth.exportSnapshot,
      activePetId: growth.activePetId,
    }),

    integrations: createIntegrationIpc({
      sendIntegrationTestEvent: services.events.sendTestEvent,
      waitForIntegrationTestReceipt: services.events.waitForTestReceipt,
      installIntegration,
      uninstallIntegration,
      agentConfigReady: agentConfigEnvReady,
    }),

    projectPets: createProjectPetsIpc({
      getStore: services.projectRouting.store,
      availablePetIds: petCatalog.availableIds,
      paths,
      chooseProjectPetTitle: () => t('chooseProjectPet'),
      chooseProjectPetHelp: () => t('chooseProjectPetHelp'),
      logError: (message, error) => console.error(message, error),
    }),

    onboarding: createOnboardingIpc({
      store: onboardingStore,
    }),

    projectMcp: createProjectMcpIpc({
      paths,
      projects: services.projectMcp,
      locale: () => preferences.current().locale,
    }),

    pets: createPetsIpc({
      builtinPetsPath: () => petCatalog.builtinPetsFile,
      customPetsPath: hookScriptDeployPath,
      pluginsEnabled: () => plugins.contexts.preferences()?.pluginsEnabled === true,
      pluginContexts: plugins.contexts.all,
      enabledPluginRoot: plugins.contexts.root,
      locale: () => locale.value,
      pluginRevision: plugins.contexts.revision,
    }),

    petAssets: createPetAssetIpc({
      paths,
      customPetsRoot: hookScriptDeployPath,
      ensureDir: directory => ensureDirectoryWithin(hookScriptDeployPath(), directory),
      writeFileEnsured: (filePath, contents) => writeFileWithin(hookScriptDeployPath(), filePath, contents),
      petImport: services.petImport,
      fs: fs.promises,
    }),
  }
}
