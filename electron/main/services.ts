import { broadcast } from '../ipc/emit.ts'
import { IPC } from '#shared/ipc/contract.ts'
import type { PluginDataRead } from '#shared/types/plugin-data.ts'
import { readPluginQuota } from '../plugin-data/quota.ts'
import { createPluginDataSignals } from '../plugin-data/signals.ts'
import { createPluginSkillReader, scanSkills, skillRoots } from '../plugin-data/skills.ts'
import { createTurnLedger } from '../plugin-data/turns.ts'
import { createPluginUsageReader } from '../plugin-data/usage.ts'
import { quotaService } from '../quota.ts'
import { createQuotaReadings } from '../quota/readings.ts'
import { join, resolve } from 'node:path'
import { app, BrowserWindow, dialog, globalShortcut, nativeTheme, powerMonitor, safeStorage, screen, session, shell, WebContentsView } from 'electron'
import tokensCss from '#shared/styles/tokens.css?raw'
import type { AgentStatusEvent } from '#shared/types/agent.ts'
import { clamp } from '#shared/utils/number.ts'
import { DEFAULT_PET_ID } from '#shared/utils/pet-id.ts'
import { rasterContentType } from '#shared/utils/pet-sprite-validation.ts'
import { initialPetWindowSize } from '#shared/utils/pet-window-size.ts'
import { AchievementStore } from '../achievements.ts'
import { createAgentAdapterOperations } from '../agent-adapter-operations.ts'
import { createAgentAdapterRegistry } from '../agent-adapter.ts'
import { endedSessions } from '../agent-session-processes.ts'
import { agentConfigEnvReady, currentAgentConfigDirs } from '../agent-config-dirs.ts'
import { withAnswerableClaudeNotice } from '../claude-permission-notice.ts'
import { DesktopNotificationService } from '../desktop-notifications.ts'
import { DesktopPreferencesStore } from '../desktop-preferences.ts'
import { createLoginItemAdapter } from '../login-item.ts'
import { DesktopTrayController } from '../desktop-tray.ts'
import { logMain, mainLogger } from '../diagnostics/main-log.ts'
import { eventPipelineStats } from '../event-stats.ts'
import { HistoryStore } from '../history.ts'
import { locale, setLocale, t } from '../i18n.ts'
import { ensurePresentationMcpScript, syncClaudePermissionRespondOptIn } from '../integrations/hook-script.ts'
import { requireNodeBin, resolveNodeBin } from '../integrations/node-runtime.ts'
import { hookScriptDeployPath, presentationMcpScriptPath } from '../integrations/paths.ts'
import { LocalUsageReader } from '../local-usage.ts'
import { PanelSizeStore } from '../panel-size-store.ts'
import { PetImportStaging } from '../pet-import/staging.ts'
import { sanitizePetId } from '../pet-id.ts'
import { pluginHostAssets } from '../plugin-host-assets.ts'
import { PluginHostWindowController } from '../plugin-host-window.ts'
import { handlePluginProtocolRequest } from '../plugin-protocol.ts'
import { codeDirectoryOf, PLUGIN_ARCHIVE_SKIN_IMAGE_MAX_BYTES } from '../plugin-registry.ts'
import { createProcessControl } from '../port-inventory-process-control.ts'
import { createPortInventory } from '../port-inventory.ts'
import { ProgressionStore } from '../progression.ts'
import { ProjectMcpRegistryStore } from '../project-mcp-registry.ts'
import { createProjectMcpService } from '../project-mcp-service.ts'
import { installProjectMcp, planProjectMcp, removeProjectMcp } from '../project-mcp-setup.ts'
import { ProjectRoutingStore } from '../project-routing.ts'
import { readRegularFileWithin } from '../regular-file.ts'
import { setupEnvironment } from '../setup-environment.ts'
import { takeSessionJumpContext, withSessionJumpContext } from '../session-jump-context.ts'
import { familyHasTranscript, locateTranscript, probeTranscript } from '../transcript-turn-end.ts'
import { readWindowState, writeWindowState } from '../window-state.ts'
import { createWindowsFullscreenDetector } from '../windows-fullscreen-detector.ts'
import { createAppProtocolHandler } from './app-protocol.ts'
import { createAppUpdateService } from './app-update-service.ts'
import { appUserDataPaths } from './app-user-data.ts'
import { createDbMaintenanceService } from './db-maintenance-service.ts'
import { createDesktopShell } from './desktop-shell.ts'
import { createDesktopWindows } from './desktop-windows.ts'
import { createDiagnosticsService } from './diagnostics-service.ts'
import { createEventIngress } from './event-ingress.ts'
import { createGrowthService } from './growth-service.ts'
import { createHistoryBroadcast, createHistoryService } from './history-service.ts'
import type { HookStartupMarker } from './hook-startup-marker.ts'
import { createLocalServers } from './local-servers.ts'
import { createNativeDialogs } from './native-dialogs.ts'
import { createPanelGeometry } from './panel-geometry.ts'
import { createPermissionService } from './permission-service.ts'
import { createPetCatalog } from './pet-catalog.ts'
import { createPetMotion } from './pet-motion.ts'
import { createPetPlacement } from './pet-placement.ts'
import { createPluginCatalogService } from './plugin-catalog-service.ts'
import { requestPluginNetwork } from './plugin-network-request.ts'
import { createPluginService } from './plugin-service.ts'
import { createPluginSuite } from './plugin-suite.ts'
import { resolveLocalPorts } from './ports.ts'
import { applyPreferenceEffects } from './preference-effects.ts'
import { createPreferencesService } from './preferences-service.ts'
import { createPresentationService } from './presentation-service.ts'
import { createProjectRoutingService } from './project-routing-service.ts'
import { createRendererBroadcasts } from './renderer-broadcasts.ts'
import { createRendererPage } from './renderer-page.ts'
import { createSessionJumpService } from './session-jump-runtime.ts'
import { showSystemNotice } from './system-notice.ts'
import { createWindowPresence } from './window-presence.ts'
import { createWindowVisibility } from './window-visibility.ts'

const IS_MAC = process.platform === 'darwin'
const IS_WINDOWS = process.platform === 'win32'
const logError = (message: string, error?: unknown): void => console.error(message, error)

function petScale(): number {
  const scale = parseFloat(process.env.PET_SCALE || '1')
  return clamp(Number.isNaN(scale) ? 1 : scale, 0.3, 5)
}

function isOnBatteryPower(): boolean {
  try {
    return powerMonitor.isOnBatteryPower()
  } catch {
    return false
  }
}

export interface MainServicesOptions {
  hookMarker: Pick<HookStartupMarker, 'listening' | 'clear'>
}

/**
 * 主行程的組裝點：每個服務只拿到自己需要的函式，彼此不直接引用。
 * 這裡只建立物件、不碰磁碟與視窗；啟動與關閉的順序在 `lifecycle.ts`。
 */
export function createMainServices(options: MainServicesOptions) {
  const paths = appUserDataPaths
  const customPetsRoot = () => resolve(hookScriptDeployPath(), 'custom')
  let quitting = false
  let rendererErrorCount = 0

  const page = createRendererPage(process.env.VITE_DEV_SERVER_URL, app.isPackaged)
  const dialogs = createNativeDialogs(dialog)

  const windows = createDesktopWindows({
    page,
    preloadPath: join(__dirname, 'preload.js'),
    devTools: !app.isPackaged,
    isAppReady: () => app.isReady(),
    isQuitting: () => quitting,
    createWindow: windowOptions => new BrowserWindow(windowOptions),
    petBounds: () => placement.restore(readWindowState(), initialPetWindowSize(petScale())),
    panelSize: () => geometry.currentPanelSize(),
    events: {
      petCreated: () => visibility.onPetCreated(),
      petReady: () => { void plugins.sync() },
      petLoaded: () => placement.broadcastMode(),
      petPageLost: () => permission.reportShown(null),
      petVisibilityChanged: () => {
        plugins.suite()?.feed.onVisibilityChanged()
        desktopShell.rebuildTray()
        permission.scheduleSync()
      },
      petCloseRequested: () => presence.hidePet(),
      petClosed: () => {
        visibility.onClosed('pet')
        placement.onPetClosed()
        motion.dispose()
      },
      panelCreated: () => visibility.applyMacFullscreenPolicy(),
      panelShown: size => plugins.suite()?.panelView.relayout(size),
      panelHidden: () => plugins.suite()?.panelView.onPanelWindowHidden(),
      panelReloading: () => plugins.suite()?.panelView.onPanelRendererReload(),
      panelWillResize: () => geometry.onWillResize(),
      panelResized: size => {
        plugins.suite()?.panelView.relayout(size)
        geometry.onResized()
      },
      panelBlurred: () => presence.onPanelBlurred(),
      panelClosed: () => {
        plugins.suite()?.panelView.close()
        presence.onPanelClosed()
        visibility.onClosed('panel')
      },
      shown: window => {
        growth.resyncProgression(window)
        historyBroadcast.resync(window)
      },
      changed: () => visibility.syncTargets(),
      rendererRecovered: resyncRenderers,
      rendererGaveUp: () => showSystemNotice(t('reliability.renderer.gaveUpTitle'), t('reliability.renderer.gaveUpBody')),
    },
  })
  const broadcasts = createRendererBroadcasts(windows)
  const historyBroadcast = createHistoryBroadcast(windows.all)

  const servers = createLocalServers({
    ports: resolveLocalPorts(process.env, app.isPackaged),
    verbose: !app.isPackaged,
    onHealthChanged: broadcasts.serverHealth,
    onPersistentFailure: ({ code, port }) => showSystemNotice(
      t('reliability.server.offlineTitle'),
      t(code === 'EADDRINUSE' ? 'reliability.server.portBusyBody' : 'reliability.server.failedBody', { port }),
    ),
  })

  const preferences = createPreferencesService({
    openStore: capabilities => new DesktopPreferencesStore(
      paths().desktopPreferences,
      createLoginItemAdapter({
        platform: process.platform,
        app,
        execPath: process.execPath,
        portableExecutableFile: process.env.PORTABLE_EXECUTABLE_FILE,
      }),
      capabilities,
    ),
    capabilities: () => visibility.capabilities(),
    setLocale: value => {
      const before = locale.value
      setLocale(value)
      if (locale.value !== before) plugins.suite()?.announceLocale(locale.value)
    },
    onUpdated: (previous, next) => applyPreferenceEffects({
      placement, visibility, permission, presentation, growth, broadcasts,
      feed: () => plugins.suite()?.feed ?? null,
      rebuildTray: () => desktopShell.rebuildTray(),
    }, previous, next),
    onCapabilitiesChanged: next => {
      broadcasts.preferences(next)
      permission.scheduleSync()
    },
    onDndExpired: () => desktopShell.takeDndSummary(),
  })

  const placement = createPetPlacement({
    windows,
    // 延後綁定：Electron 的 screen 模組要等 app ready 後才能使用。
    screen: {
      getDisplayMatching: rect => screen.getDisplayMatching(rect),
      getAllDisplays: () => screen.getAllDisplays(),
      getPrimaryDisplay: () => screen.getPrimaryDisplay(),
      getCursorScreenPoint: () => screen.getCursorScreenPoint(),
    },
    writeWindowState,
    edgeModeEnabled: () => preferences.current().edgeModeEnabled,
    hasActivePermissionRequests: () => permission.hasActiveRequests(),
    isDragging: () => motion.isDragging(),
    repositionPanel: () => geometry.repositionVisiblePanel(),
    onVisibilityChanged: () => plugins.suite()?.feed.onVisibilityChanged(),
    onModeApplied: () => desktopShell.rebuildTray(),
  })

  const motion = createPetMotion({
    windows,
    placement,
    cursorPoint: () => screen.getCursorScreenPoint(),
    repositionPanel: () => geometry.repositionVisiblePanel(),
    canWalk: () => {
      const { shimejiEnabled, dndEnabled } = preferences.current()
      return shimejiEnabled && !dndEnabled && !permission.hasActiveRequests() && !isOnBatteryPower()
    },
  })

  const geometry = createPanelGeometry({
    windows,
    screen: {
      getDisplayMatching: rect => screen.getDisplayMatching(rect),
      getPrimaryDisplay: () => screen.getPrimaryDisplay(),
    },
    createSizeStore: () => new PanelSizeStore(paths().panelSize),
    supportsWillResize: IS_MAC || IS_WINDOWS,
  })

  const visibility = createWindowVisibility({
    windows,
    platform: process.platform,
    contentProtectionSupported: typeof BrowserWindow.prototype.setContentProtection === 'function',
    preferences: preferences.current,
    syncCapabilities: preferences.syncCapabilities,
    hasActivePermissionRequests: () => permission.hasActiveRequests(),
    hasPermissionAttention: () => permission.hasAttention(),
    onVisibilityChanged: () => plugins.suite()?.feed.onVisibilityChanged(),
    createFullscreenDetector: createWindowsFullscreenDetector,
    logError,
  })

  const presence = createWindowPresence({
    windows,
    visibility,
    showPetInactive: () => IS_MAC && preferences.current().fullscreenAutoHideEnabled,
    isDialogOpen: dialogs.isOpen,
    expandDockedPet: () => { if (placement.mode() === 'edge') placement.applyMode({ mode: 'normal' }) },
    applyPanelSize: geometry.applyCurrentPanelSize,
    closePluginView: reason => plugins.suite()?.panelView.close(reason),
    isPluginView: (view): view is WebContentsView => view instanceof WebContentsView,
    onChanged: () => desktopShell.rebuildTray(),
  })

  const sessionJump = createSessionJumpService(preferences.current)

  const desktopShell = createDesktopShell({
    createNotifications: onAttentionChanged => new DesktopNotificationService({
      logFilePath: paths().notificationLog,
      getPreferences: preferences.current,
      isAppFocused: () => windows.all().some(window => window?.isFocused()),
      onNotificationClick: target => { void openNotificationTarget(target) },
      onAttentionChanged,
    }),
    createTray: () => new DesktopTrayController(join(__dirname, '..', 'build', 'icon.png'), {
      getPreferences: preferences.current,
      // 原生勾選框點下就自己變了；值沒變時（例如系統拒絕開機啟動）沒有偏好副作用，要靠重建還原。
      updatePreferences: patch => {
        preferences.update(patch)
        desktopShell.rebuildTray()
      },
      isPetVisible: presence.isPetVisible,
      showPet: presence.showPet,
      hidePet: presence.hidePet,
      openPanel: () => presence.showPanel('restore'),
      openSettings: () => presence.showPanel('settings'),
      getPetMode: placement.mode,
      getPluginCommands: plugins.contexts.trayCommands,
      invokePluginCommand: (pluginId, commandId) => {
        const suite = plugins.suite()
        const result = suite?.commands.invoke(pluginId, commandId)
        if (result && !result.ok) suite?.broker.recordSystemDiagnostic(pluginId, result.error, 'command.tray')
      },
      onPluginCommandsOmitted: plugins.contexts.reportTrayOverflow,
      toggleMiniMode: placement.toggleMini,
      reloadPet: windows.reloadRenderers,
      quit: () => app.quit(),
    }),
  })

  const permission = createPermissionService({
    auditPath: () => paths().permissionAudit,
    legacyAuditPath: () => paths().legacyPermissionAudit,
    servers,
    platform: process.platform,
    shortcuts: {
      register: (accelerator, callback) => globalShortcut.register(accelerator, callback),
      unregister: accelerator => globalShortcut.unregister(accelerator),
      isRegistered: accelerator => globalShortcut.isRegistered(accelerator),
    },
    isAppReady: () => app.isReady(),
    powerMonitor,
    preferences: preferences.current,
    isPetVisible: () => presence.isPetVisible(),
    expandPet: () => { if (placement.mode() !== 'normal') placement.applyMode({ mode: 'normal' }) },
    onRequestsChanged: desktopShell.setPermissionRequests,
    onAttentionToggled: visibility.applyMacFullscreenPolicy,
    broadcast: broadcasts.permissionRequests,
    syncClaudeOptIn: syncClaudePermissionRespondOptIn,
    logWarn: message => logMain('warn', 'permission', message),
  })

  const presentation = createPresentationService({
    servers,
    preferences: preferences.current,
    broadcast: broadcasts.presentationIntent,
  })

  const quota = createQuotaReadings({
    fetch: quotaService.getUsage,
    record: usage => history.store()?.recordQuotaSnapshot(usage) ?? false,
    onRecorded: () => historyBroadcast.updated(),
    broadcast: usage => broadcast(windows.all(), IPC.quota.onQuotaUsageUpdated, usage),
    onFresh: () => pluginSignals.changed('quota'),
    logError,
  })
  const pluginSignals = createPluginDataSignals(topic => plugins.suite()?.announceData(topic))
  const turns = createTurnLedger({ now: Date.now, onChanged: () => pluginSignals.changed('turns') })
  const usage = createPluginUsageReader({ history: () => history.store(), logError })
  const skills = createPluginSkillReader({
    scan: async () => {
      await agentConfigEnvReady()
      return scanSkills(skillRoots(setupEnvironment().homeDir(), currentAgentConfigDirs()))
    },
    logError,
  })
  const readPluginData: Record<PluginDataRead, (query: unknown) => unknown> = {
    usage: usage.query,
    quota: () => readPluginQuota({ latest: quotaService.latest, read: quota.read, now: Date.now }),
    turns: turns.list,
    skills: skills.list,
  }

  const plugins = createPluginService({
    windows,
    codeRoot: entry => codeDirectoryOf(paths().pluginRoot(entry.id), entry),
    dndEnabled: () => preferences.current().dndEnabled,
    createSuite: (contexts, live, sync, disableCrashed) => createPluginSuite({
      userDataDirectory: paths().root,
      uiPreloadPath: join(__dirname, 'plugin-ui-preload.js'),
      tokensCss,
      electron: { session, safeStorage, nativeTheme, shell, app },
      windows,
      contexts,
      live,
      showDialog: (parent, messageBox) => dialogs.showMessageBox(parent, messageBox),
      createWebContentsView: viewOptions => new WebContentsView(viewOptions),
      createHostWindow: hostOptions => new PluginHostWindowController(hostOptions),
      requestNetwork: requestPluginNetwork,
      ports: { inventory: createPortInventory(), processControl: createProcessControl() },
      translate: t,
      locale,
      log: logMain,
      readData: (topic, query) => readPluginData[topic](query),
      ownPorts: () => Object.values(servers.ports),
      dndEnabled: () => preferences.current().dndEnabled,
      isFeedVisible: () => presence.isPetVisible() && placement.mode() === 'normal' && !visibility.isPetHiddenByFullscreen(),
      rendererOrigin: page.origin,
      submitReaction: presentation.submitPluginReaction,
      sync,
      disableCrashed,
      send: broadcasts.plugins,
    }),
    onSkinsChanged: removedPetIds => {
      petCatalog.invalidate()
      broadcasts.skinsChanged(removedPetIds)
    },
    onSynced: () => desktopShell.rebuildTray(),
  })
  const pluginCatalog = createPluginCatalogService({ plugins: plugins.suite, appVersion: () => app.getVersion(), translate: t })
  const appUpdate = createAppUpdateService({
    plugins: plugins.suite,
    userDataDirectory: () => paths().root,
    appVersion: () => app.getVersion(),
    translate: t,
    openExternal: url => shell.openExternal(url),
  })

  const petCatalog = createPetCatalog({
    builtinPetsFile: app.isPackaged
      ? join(app.getAppPath(), 'dist', 'pets', 'pets.json')
      : join(__dirname, '..', 'dist', 'pets', 'pets.json'),
    customPetsRoot,
    pluginSkinPetIds: plugins.contexts.skinPetIds,
  })
  const petImport = new PetImportStaging({
    root: hookScriptDeployPath(),
    sanitizePetId,
    builtinPetIds: petCatalog.builtinPetIds,
  })

  const projectRouting = createProjectRoutingService({
    openStore: () => new ProjectRoutingStore(paths().projectRouting, { defaultPetId: DEFAULT_PET_ID }),
    availablePetIds: petCatalog.availableIdsCached,
  })

  const growth = createGrowthService({
    history: () => history.store(),
    notifyUnlock: desktopShell.showAchievement,
    getWindows: windows.all,
    openProgressionStore: () => new ProgressionStore(paths().progression),
    openAchievementStore: () => new AchievementStore(paths().achievements),
    achievementsEnabled: () => preferences.current().achievementsEnabled,
    logError,
    logMain,
  })

  const history = createHistoryService({
    isQuitting: () => quitting,
    projectRouting: projectRouting.store,
    pruneProgression: () => growth.progression()?.pruneStaleActivity(),
    databasePath: () => paths().history,
    openStore: databasePath => {
      const onUsageChanged = () => pluginSignals.changed('usage')
      const store = new HistoryStore(databasePath, { onUsageChanged })
      // 開庫前讀不到用量；重試或復原成功後要讓插件重讀。
      onUsageChanged()
      return store
    },
    createLocalUsageReader: readerOptions => new LocalUsageReader(readerOptions),
    homeDir: () => app.getPath('home'),
    configDirs: () => {
      const { claude, codex } = currentAgentConfigDirs()
      return { claude: claude.path, codex: codex.path }
    },
    isOnBatteryPower,
    onRecovered: () => showSystemNotice(t('reliability.history.recoveredTitle'), t('reliability.history.recoveredBody')),
    onHistoryUpdated: historyBroadcast.updated,
    onLocalRecordsImported: growth.syncLocalTokenUsage,
    onLocalScanFinished: growth.evaluateLocalTokens,
    onDeferredStartupWork: growth.reconcileFromHistory,
    logError,
  })

  const dbMaintenance = createDbMaintenanceService({
    databases: () => ({
      history: { path: paths().history, store: history.store() },
      progression: { path: paths().progression, store: growth.progression() },
      achievements: { path: paths().achievements, store: growth.achievements() },
    }),
    isLocalScanActive: () => history.pendingScan() !== null,
    logError,
  })

  const adapters = createAgentAdapterRegistry(createAgentAdapterOperations({
    claudePermissionRespondEnabled: permission.isClaudeRespondEnabled,
  }))

  const events = createEventIngress({
    windows,
    servers,
    hookMarker: options.hookMarker,
    transcripts: {
      configDir: family => currentAgentConfigDirs()[family].path,
      hasTranscript: familyHasTranscript,
      locate: locateTranscript,
      probe: probeTranscript,
      endedSessions,
      onTurnEnd: turns.end,
    },
    normalize: normalizeEvent,
    consumers: [
      { name: 'Session jump', handle: event => sessionJump.record(event, takeSessionJumpContext(event)) },
      { name: 'Desktop notification', handle: desktopShell.handleEvent },
      { name: 'Growth', handle: growth.handleEvent },
      { name: 'Plugin turns', handle: turns.record },
      // Same-turn events share one SQLite commit; the broadcast is coalesced too.
      { name: 'History', handle: event => history.store()?.queueEvent(event, event.routedPetId ?? growth.activePetId(), historyBroadcast.updated) },
    ],
  })

  const diagnostics = createDiagnosticsService({
    app: () => ({
      version: app.getVersion(),
      electron: process.versions.electron ?? '',
      chrome: process.versions.chrome ?? '',
      node: process.versions.node ?? '',
      platform: process.platform,
      arch: process.arch,
      packaged: app.isPackaged,
      locale: locale.value,
    }),
    documentsDirectory: () => app.getPath('documents'),
    readRecentLog: lines => mainLogger().readRecent(lines),
    dialogs,
    windows,
  })

  const handleProtocol = createAppProtocolHandler({
    rendererRoot: resolve(join(__dirname, '../dist')),
    customPetsRoot,
    importPreviewDirectory: token => petImport.previewDirectory(token),
    pluginRequest: url => handlePluginProtocolRequest(url, {
      pluginRootForId: plugins.contexts.root,
      hostAssets: pluginHostAssets,
      pluginSkinAssetForId: async (pluginId, relativePath) => {
        const skin = plugins.contexts.get(pluginId)?.manifest.contributes.skins?.find(candidate => candidate.spritesheet === relativePath)
        if (!skin) return undefined
        const root = plugins.contexts.root(pluginId)
        const data = root ? await readRegularFileWithin(root, relativePath, PLUGIN_ARCHIVE_SKIN_IMAGE_MAX_BYTES) : null
        const contentType = data ? rasterContentType(data) : null
        return data && contentType ? { data, contentType } : null
      },
    }),
    themeRequest: async (url, method) => (
      await plugins.suite()?.themes.handleRequest(url, method) ?? new Response('Not found', { status: 404 })
    ),
  })

  // 渲染端重新載入後沒有任何狀態，全部重送一次。
  function resyncRenderers(): void {
    placement.broadcastMode()
    broadcastPowerSave()
    const suite = plugins.suite()
    broadcasts.plugins.badges(suite?.badges.list() ?? [])
    broadcasts.plugins.unreadCount(suite?.feed.unreadCount() ?? 0)
    growth.broadcastProgression()
    growth.broadcastAchievements()
    historyBroadcast.updated()
    permission.scheduleSync()
    broadcasts.preferences(preferences.current())
  }

  function broadcastPowerSave(): void {
    broadcasts.powerSave(isOnBatteryPower())
  }

  // Switching to the session's app happens only when allowed (macOS, allowlisted app, both toggles on); anything else opens the Sessions tab.
  async function openNotificationTarget(target?: { source: string; sessionId: string }): Promise<void> {
    try {
      if (target && await sessionJump.switchFromNotification(target)) return
    } catch (error) {
      logError('Switching to the session app failed', error)
    }
    presence.showPanel('sessions')
  }

  async function normalizeEvent(input: unknown, receivedAt?: number): Promise<{ ok: true; event: AgentStatusEvent } | { ok: false; error: string }> {
    const normalized = withAnswerableClaudeNotice(await adapters.normalize(input, receivedAt), {
      enabled: permission.isClaudeRespondEnabled(),
      hasRecentRequest: permission.hasRecentRequest,
    })
    if (!normalized.ok) return normalized
    return { ok: true, event: withSessionJumpContext(input, await projectRouting.route(input, normalized.event, receivedAt)) }
  }

  diagnostics.register({
    localServers: () => servers.snapshot().servers.map(({ id, port, state, attempt, code }) => ({ id, port, state, attempt, code: code ?? null })),
    pluginHost: () => plugins.suite()?.host.diagnostics() ?? null,
    rendererErrors: () => ({ count: rendererErrorCount }),
    eventPipeline: () => ({ ...eventPipelineStats }),
    stores: () => ({
      history: history.store() ? 'ready' : 'unavailable',
      achievements: growth.achievements() ? 'ready' : 'unavailable',
      achievementInitRetries: growth.achievementRetries(),
      progression: growth.progression() ? 'ready' : 'unavailable',
      plugins: plugins.suite() ? 'ready' : 'unavailable',
      sessionsTracked: events.sessions().length,
    }),
  })

  return {
    page,
    dialogs,
    windows,
    broadcasts,
    historyBroadcast,
    quota,
    pluginSignals,
    servers,
    preferences,
    placement,
    motion,
    geometry,
    visibility,
    presence,
    sessionJump,
    desktopShell,
    permission,
    presentation,
    plugins,
    pluginCatalog,
    appUpdate,
    petCatalog,
    petImport,
    projectRouting,
    projectMcp: createProjectMcpService({
      registry: new ProjectMcpRegistryStore(paths().projectMcpRegistry),
      ensureScript: ensurePresentationMcpScript,
      installOptions: write => ({ nodeExecutable: write ? requireNodeBin() : resolveNodeBin(), bridgePath: presentationMcpScriptPath() }),
      setup: { plan: planProjectMcp, install: installProjectMcp, remove: removeProjectMcp },
    }),
    growth,
    history,
    dbMaintenance,
    adapters,
    events,
    diagnostics,
    handleProtocol,
    isOnBatteryPower,
    broadcastPowerSave,
    countRendererError: () => { rendererErrorCount += 1 },
    beginQuit: () => { quitting = true },
  }
}

export type MainServices = ReturnType<typeof createMainServices>
