import type { OnboardingAction, OnboardingState } from '../types/onboarding.ts'
import type { DesktopPreferences, DesktopPreferencesPatch } from '../types/desktop.ts'
import type { AppUpdateCheckResponse, AppUpdateState } from '../types/app-update.ts'
import type { SessionJumpRequest, SessionJumpResult } from '../types/session-jump.ts'
import type { PermissionDecisionValue, PermissionRequestStatus, PermissionRequestView, PermissionAuditEntry } from '../types/permission.ts'
import type { ProgressionAwardEvent, ProgressionInsights, ProgressionSnapshot } from '../types/progression.ts'
import type { AchievementSnapshot, AchievementUnlock } from '../types/achievement.ts'
import type { DbMaintenanceResult, GrowthResetArmResult, GrowthResetResult } from '../types/growth-maintenance.ts'
import type { HistoryClearResult, HistoryCommandResult, HistoryExportRequest, HistorySessionDetail, HistorySessionPage, HistorySessionQuery, HistorySummary, HistoryUsageBlock } from '../types/history.ts'
import type { PetWindowMode, PetWindowModeState } from '../types/pet-window.ts'
import type { PetBehaviorManifest, PluginSkinPetSource } from '../types/pet.ts'
import type { PetAssetResult } from '../types/pet-asset.ts'
import type { PetImportCommitResult, PetImportDecision, PetImportPrepareResult } from '../types/pet-import.ts'
import type { AgentSession, AgentSource, AgentStatusEvent } from '../types/agent.ts'
import type { AgentAdapterId } from '../types/agent.ts'
import type { LocalServerHealthSnapshot, LocalServerId } from '../types/reliability.ts'
import type { PresentationIntent, PresentationStatusUpdate } from '../types/presentation.ts'
import type { PanelThemeIpcResult, PanelThemeMode, PanelThemeRef, PanelThemeState, PanelThemeUserImageOptions, PetThemeState } from '../types/panel-theme.ts'
import type { PanelThemeValidateIpcResult, UserPanelThemeDefinition, UserPanelThemeIpcResult } from '../types/panel-theme-user.ts'
import type {
  PluginBadgeView,
  PluginBrokerDiagnostic,
  PluginBrokerLogEntry,
  PluginFeedItem,
  PluginEventSourceStatusView,
  PluginGlobalPreferencesPatch,
  PluginInstallPlan,
  PluginNotificationRecord,
  PluginPanelPlugin,
  PluginPanelSettingsSnapshot,
  PluginPanelResult,
  PluginPanelSnapshot,
  PluginPanelViewClosedEvent,
  PluginPreferences,
  PluginSettingScalar,
} from '../types/plugin.ts'
import type { PluginCatalogPanelItem } from '../types/plugin-catalog.ts'
import type {
  ProjectMcpApplyRequest,
  ProjectMcpPlan,
  ProjectMcpRegistrySnapshot,
  ProjectMcpRemovalSummary,
  ProjectMcpSetupSummary,
} from '../types/project-mcp.ts'
import type { ProjectPetArchiveResult, ProjectPetCommandResult, ProjectPetView } from '../types/project-pet.ts'

import type {
  AdapterDiagnoseIpcResult,
  AdapterInstallIpcResult,
  AdapterIntegrationStatusIpcResult,
} from '../types/ipc.ts'
import type { QuotaUsageResult } from '../types/quota.ts'
import { asRecord } from '../utils/value-guards.ts'
import { event, invoke, send, type RendererMember } from './define.ts'

/**
 * renderer 與主程序之間唯一的 IPC 契約：preload、型別、主程序註冊與安全清單都由這張表導出。
 * 鍵是 `window.electronAPI` 的成員名稱；頻道名稱已隨版本發佈，不可更改。
 */
export const IPC = {
  reliability: {
    reportRendererError: send<(report: { message: string; stack?: string; kind: 'vue' | 'unhandledrejection' | 'error' }) => void>('renderer-error-report', 'app'),
    reloadRenderer: send<() => void>('renderer-reload', 'app'),
    exportDiagnostics: invoke<() => { ok: boolean; canceled?: boolean }>('diagnostics-export', 'panel'),
    getSessionSnapshot: invoke<() => Array<Omit<AgentSession, 'key' | 'permissionNotice'>>>('session-snapshot-get', 'app'),
    getServerHealth: invoke<() => LocalServerHealthSnapshot>('server-health-get', 'app'),
    retryServerHealth: invoke<(id?: LocalServerId) => LocalServerHealthSnapshot>('server-health-retry', 'panel'),
    onServerHealthChanged: event<[snapshot: LocalServerHealthSnapshot]>('server-health-changed', (callback, payload) => {
      if (Array.isArray(asRecord(payload)?.servers)) callback(payload as LocalServerHealthSnapshot)
    }),
  },
  sessionJump: {
    runSessionJump: invoke<(request: SessionJumpRequest) => SessionJumpResult>('session-jump', 'app'),
  },
  agentEvents: {
    // 主程序把同一輪的事件合併成一批送出。
    onAgentStatusEvent: event<[events: readonly AgentStatusEvent[]], [event: AgentStatusEvent]>('agent-status-event', (callback, payload) => {
      for (const item of Array.isArray(payload) ? payload : [payload]) callback(item as AgentStatusEvent)
    }),
    onPresentationIntent: event<[intent: PresentationIntent]>('presentation-intent'),
  },
  panelTheme: {
    getPanelThemeState: invoke<() => PanelThemeIpcResult>('panel-theme-state-get', 'panel'),
    setPanelThemeAppearance: send<(appearance: { mode: PanelThemeMode; forcedColors: boolean }) => void>('panel-theme-appearance-set', 'panel'),
    setPanelThemeSlot: invoke<(mode: PanelThemeMode, ref: PanelThemeRef | null) => PanelThemeIpcResult>('panel-theme-slot-set', 'panel'),
    importPanelThemeUserImage: invoke<(ref: PanelThemeRef, mode: PanelThemeMode) => PanelThemeIpcResult>('panel-theme-user-image-import', 'panel'),
    clearPanelThemeUserImage: invoke<(ref: PanelThemeRef, mode: PanelThemeMode) => PanelThemeIpcResult>('panel-theme-user-image-clear', 'panel'),
    setPanelThemeUserImageOptions: invoke<(ref: PanelThemeRef, mode: PanelThemeMode, options: PanelThemeUserImageOptions) => PanelThemeIpcResult>('panel-theme-user-image-options-set', 'panel'),
    getPetStatusTheme: invoke<() => PetThemeState>('panel-theme-pet-status-get', 'pet'),
    onPetStatusThemeChanged: event<[state: PetThemeState]>('panel-theme-pet-status-changed'),
    onPanelThemeChanged: event<[state: PanelThemeState]>('panel-theme-changed'),
  },
  userPanelTheme: {
    validatePanelTheme: invoke<(definition: unknown) => PanelThemeValidateIpcResult>('panel-theme-validate', 'panel'),
    listUserPanelThemes: invoke<() => UserPanelThemeIpcResult>('panel-theme-user-list', 'panel'),
    createUserPanelTheme: invoke<(name: string, definition: UserPanelThemeDefinition) => UserPanelThemeIpcResult>('panel-theme-user-create', 'panel'),
    updateUserPanelTheme: invoke<(id: string, definition: UserPanelThemeDefinition, name?: string) => UserPanelThemeIpcResult, [id: string, definition: UserPanelThemeDefinition, name?: string]>('panel-theme-user-update', 'panel', (id, definition, name) => name === undefined ? [id, definition] : [id, definition, name]),
    renameUserPanelTheme: invoke<(id: string, name: string) => UserPanelThemeIpcResult>('panel-theme-user-rename', 'panel'),
    duplicateUserPanelTheme: invoke<(id: string, name: string) => UserPanelThemeIpcResult>('panel-theme-user-duplicate', 'panel'),
    deleteUserPanelTheme: invoke<(id: string) => UserPanelThemeIpcResult>('panel-theme-user-delete', 'panel'),
    exportUserPanelTheme: invoke<(id: string) => UserPanelThemeIpcResult>('panel-theme-user-export', 'panel'),
    importUserPanelTheme: invoke<() => UserPanelThemeIpcResult>('panel-theme-user-import', 'panel'),
  },
  pluginPanelView: {
    getPluginPanelSnapshot: invoke<() => PluginPanelResult<PluginPanelSnapshot>>('plugin-panel-snapshot', 'panel'),
    invokePluginCommand: invoke<(pluginId: string, commandId: string) => PluginPanelResult<{ accepted: true }>>('plugin-command-invoke', 'panel'),
    openPluginPanelView: invoke<(pluginId: string, frame: unknown, content: unknown) => PluginPanelResult<{ opened: true; openToken: number }>, [pluginId: string, bounds: { frame: unknown; content: unknown }]>('plugin-panel-view-open', 'panel', (pluginId, frame, content) => [pluginId, { frame, content }]),
    closePluginPanelView: send<(openToken: number) => void>('plugin-panel-view-close', 'panel'),
    setPluginPanelViewBounds: send<(openToken: number, frame: unknown, content: unknown, viewport: unknown) => void, [{ openToken: number; frame: unknown; content: unknown; viewport: unknown }]>('plugin-panel-view-bounds', 'panel', (openToken, frame, content, viewport) => [{ openToken, frame, content, viewport }]),
    onPluginPanelViewClosed: event<[event: PluginPanelViewClosedEvent]>('plugin-panel-view-closed'),
    openPluginPanelFromPet: invoke<(pluginId: string) => boolean>('plugin-panel-view-open-from-pet', 'pet'),
  },
  pluginSettings: {
    getPluginSettings: invoke<(pluginId: string) => PluginPanelResult<PluginPanelSettingsSnapshot>>('plugin-settings-get', 'panel'),
    setPluginSettings: invoke<(pluginId: string, value: Record<string, PluginSettingScalar>) => PluginPanelResult<Record<string, PluginSettingScalar>>>('plugin-settings-set', 'panel'),
    getPluginSecretConsent: invoke<() => PluginPanelResult<boolean>>('plugin-secret-consent-get', 'panel'),
    acceptPluginSecretConsent: invoke<() => PluginPanelResult<boolean>>('plugin-secret-consent-accept', 'panel'),
    setPluginSecret: invoke<(pluginId: string, key: string, value: string) => PluginPanelResult<{ configured: boolean }>>('plugin-secret-set', 'panel'),
  },
  pluginPreferences: {
    setPluginGlobalPreferences: invoke<(patch: PluginGlobalPreferencesPatch) => PluginPanelResult<PluginPreferences>>('plugin-preferences-global-set', 'panel'),
    setPluginInstancePreferences: invoke<(pluginId: string, patch: unknown) => PluginPanelResult<PluginPreferences>>('plugin-preferences-instance-set', 'panel'),
  },
  pluginCatalog: {
    listPluginCatalog: invoke<() => PluginPanelResult<PluginCatalogPanelItem[]>>('plugin-catalog-list', 'panel'),
    installPluginFromCatalog: invoke<(pluginId: string, version: string) => PluginPanelResult<PluginInstallPlan>>('plugin-catalog-install', 'panel'),
    reportInstalledPluginIssue: invoke<(pluginId: string) => PluginPanelResult<{ opened: true }>>('plugin-report-issue', 'panel'),
  },
  pluginInstall: {
    selectPluginArchive: invoke<() => PluginPanelResult<PluginInstallPlan>>('plugin-install-select', 'panel'),
    selectPluginFolder: invoke<() => PluginPanelResult<PluginInstallPlan>>('plugin-install-select-folder', 'panel'),
    installPluginPlan: invoke<(token: string, acceptAdditionalPermissions: boolean, acceptSignatureChange: boolean) => PluginPanelResult<PluginPanelPlugin>>('plugin-install-confirm', 'panel'),
    removeInstalledPlugin: invoke<(pluginId: string, keepData: boolean) => PluginPanelResult<{ removed: true; keptData: boolean }>>('plugin-remove', 'panel'),
    getPluginDiagnostics: invoke<(pluginId: string) => PluginPanelResult<{ logs: PluginBrokerLogEntry[]; diagnostics: PluginBrokerDiagnostic[] }>>('plugin-diagnostics', 'panel'),
  },
  pluginFeed: {
    onPluginFeedItem: event<[item: PluginFeedItem]>('plugin-feed-item'),
    onPluginFeedUnreadCount: event<[count: number]>('plugin-feed-unread-count'),
    getPluginFeedUnreadCount: invoke<() => number>('plugin-feed-unread-count', 'app'),
    getPluginBadges: invoke<() => PluginBadgeView[]>('plugin-badges-get', 'app'),
    onPluginBadgesChanged: event<[badges: PluginBadgeView[]]>('plugin-badges-updated'),
    getPluginEventSourceStatuses: invoke<() => PluginEventSourceStatusView[]>('plugin-event-source-list', 'panel'),
    onPluginEventSourceChanged: event<[statuses: PluginEventSourceStatusView[]]>('plugin-event-source-updated'),
    onPluginSkinsChanged: event<[removedPetIds: string[]]>('plugin-skins-changed'),
    notifyPluginSkinFallback: invoke<(petIds: string[]) => number>('plugin-skin-fallback-notify', 'app'),
    completePluginFeed: invoke<(itemId: string) => boolean>('plugin-feed-complete', 'pet'),
    openPluginFeedLink: invoke<(itemId: string) => boolean>('plugin-feed-open-link', 'app'),
    listPluginNotifications: invoke<() => PluginPanelResult<PluginNotificationRecord[]>>('plugin-notifications-list', 'panel'),
    markPluginNotificationRead: invoke<(itemId: string) => PluginPanelResult<{ read: boolean }>>('plugin-notifications-read', 'panel'),
    markAllPluginNotificationsRead: invoke<(pluginId?: string) => PluginPanelResult<{ marked: number }>>('plugin-notifications-read-all', 'panel'),
    clearPluginNotifications: invoke<(pluginId?: string) => PluginPanelResult<{ removed: number }>>('plugin-notifications-clear', 'panel'),
    onPluginNotificationsChanged: event<[]>('plugin-notifications-changed'),
    onPanelOpenPluginView: event<[pluginId: string]>('panel-open-plugin-view'),
  },
  petMotion: {
    startDrag: send<() => void>('pet-drag-start', 'pet'),
    notifyDragEnd: send<(moved: boolean) => void, [{ moved: boolean }]>('pet-drag-end', 'pet', moved => [{ moved }]),
    notifyPetHover: send<() => void>('pet-window-hover', 'pet'),
    shimejiWalkStep: send<(deltaX: number) => void, [{ deltaX: number }]>('shimeji-walk-step', 'pet', deltaX => Number.isFinite(deltaX) ? [{ deltaX }] : null),
  },
  petContextMenu: {
    showPetContextMenu: send<() => void>('pet-context-menu', 'pet'),
  },
  desktop: {
    setPetWindowMode: invoke<(mode: PetWindowMode) => PetWindowModeState>('pet-window-mode-set', 'app'),
    initializePetWindowMode: invoke<() => PetWindowModeState>('pet-window-mode-init', 'app'),
    onPetWindowModeUpdated: event<[state: PetWindowModeState]>('pet-window-mode-updated'),
    initializeDesktopPreferences: invoke<(legacySoundEnabled: boolean) => DesktopPreferences>('desktop-preferences-init', 'app'),
    openLoginItemsSettings: invoke<() => boolean>('desktop-open-login-items-settings', 'panel'),
    setDesktopPreferences: invoke<(patch: DesktopPreferencesPatch) => DesktopPreferences>('desktop-preferences-set', 'panel'),
    getPowerSaveState: invoke<() => boolean>('power-save-state', 'app'),
    onPowerSaveStateUpdated: event<[powerSave: boolean]>('power-save-state-updated'),
    onDesktopPreferencesUpdated: event<[preferences: DesktopPreferences]>('desktop-preferences-updated'),
  },
  onboarding: {
    getOnboardingState: invoke<() => OnboardingState | null>('onboarding-get', 'app'),
    updateOnboardingState: invoke<(action: OnboardingAction) => OnboardingState | null>('onboarding-update', 'app'),
  },
  appUpdate: {
    getAppUpdateState: invoke<() => AppUpdateState>('app-update-get', 'panel'),
    setAppUpdateEnabled: invoke<(enabled: boolean) => AppUpdateState>('app-update-set-enabled', 'panel'),
    checkAppUpdate: invoke<() => AppUpdateCheckResponse>('app-update-check', 'panel'),
    openAppUpdateRelease: invoke<() => boolean>('app-update-open-release', 'panel'),
  },
  progression: {
    initializeProgression: invoke<(petId?: string) => ProgressionSnapshot | null>('progression-init', 'app'),
    setProgressionPet: invoke<(petId: string) => ProgressionSnapshot | null>('progression-set-pet', 'app'),
    initializeAchievements: invoke<(petId?: string) => AchievementSnapshot | null>('achievements-init', 'app'),
    onAchievementsUpdated: event<[snapshot: AchievementSnapshot]>('achievements-updated'),
    onAchievementUnlocked: event<[unlock: AchievementUnlock]>('achievement-unlocked'),
    onProgressionUpdated: event<[snapshot: ProgressionSnapshot]>('progression-updated'),
    getProgressionInsights: invoke<(petId?: string) => ProgressionInsights | null>('progression-insights', 'app'),
    onProgressionAwarded: event<[event: ProgressionAwardEvent]>('progression-awarded'),
  },
  growthMaintenance: {
    armGrowthReset: invoke<() => GrowthResetArmResult>('growth-reset-arm', 'panel'),
    resetGrowth: invoke<(token: string) => GrowthResetResult>('growth-reset', 'panel'),
    runDbMaintenance: invoke<() => DbMaintenanceResult>('db-maintenance-run', 'panel'),
  },
  permission: {
    initializePermissionRequests: invoke<() => PermissionRequestView[]>('permission-requests-init', 'app'),
    onPermissionRequestsUpdated: event<[requests: PermissionRequestView[]]>('permission-requests-updated'),
    decidePermission: invoke<(
        requestId: string,
        decision: PermissionDecisionValue,
      ) => {
        ok: boolean
        status?: PermissionRequestStatus
        error?: 'not_found' | 'invalid_decision' | 'conflict'
      }, [{ requestId: string; decision: PermissionDecisionValue }]>('permission-decide', 'app', (requestId, decision) => [{ requestId, decision }]),
    reportShownPermission: send<(requestId: string | null) => void>('permission-shown', 'pet'),
    listPermissionAudit: invoke<() => PermissionAuditEntry[]>('permission-audit-list', 'panel'),
    clearPermissionAudit: invoke<() => { ok: boolean }>('permission-audit-clear', 'panel'),
  },
  adapters: {
    checkIntegration: invoke<() => AdapterIntegrationStatusIpcResult>('integration-status', 'app'),
    diagnoseAdapter: invoke<(id: AgentAdapterId) => AdapterDiagnoseIpcResult>('adapter-diagnose', 'panel'),
    installAdapter: invoke<(id: AgentAdapterId) => AdapterInstallIpcResult>('adapter-install', 'panel'),
    uninstallAdapter: invoke<(id: AgentAdapterId) => AdapterInstallIpcResult>('adapter-uninstall', 'panel'),
  },
  quota: {
    getQuotaUsage: invoke<(force?: boolean) => QuotaUsageResult, [force: boolean]>('quota-usage', 'app', (force = false) => [force]),
    onQuotaUsageUpdated: event<[usage: unknown]>('quota-usage-updated'),
  },
  history: {
    getHistorySummary: invoke<(projectId?: string, rangeDays?: number) => HistorySummary | null>('history-summary', 'panel'),
    getUsageBlocks: invoke<() => HistoryUsageBlock[]>('history-usage-blocks', 'panel'),
    listHistorySessions: invoke<(query?: HistorySessionQuery) => HistorySessionPage>('history-sessions', 'panel'),
    getHistorySessionDetail: invoke<(sessionId: string) => HistorySessionDetail | null>('history-session-detail', 'panel'),
    clearHistory: invoke<() => HistoryClearResult>('history-clear', 'panel'),
    exportHistory: invoke<(request?: HistoryExportRequest) => HistoryCommandResult>('history-export', 'panel'),
    revealHistoryExport: invoke<() => boolean>('history-reveal-export', 'panel'),
    onHistoryUpdated: event<[]>('history-updated'),
  },
  projectPets: {
    listProjectPets: invoke<() => ProjectPetView[]>('project-pets-list', 'panel'),
    pickProjectPet: invoke<() => ProjectPetCommandResult>('project-pets-pick', 'panel'),
    setProjectPetBinding: invoke<(projectId: string, petId: string | null) => ProjectPetCommandResult, [{ projectId: string; petId: string | null }]>('project-pets-bind', 'panel', (projectId, petId) => [{ projectId, petId }]),
    archiveProjectPet: invoke<(projectId: string) => ProjectPetArchiveResult>('project-pets-archive', 'panel'),
    getProjectPetsEnabled: invoke<() => boolean>('project-pets-get-enabled', 'panel'),
    setProjectPetsEnabled: invoke<(enabled: boolean) => boolean>('project-pets-set-enabled', 'panel'),
  },
  projectMcp: {
    setupProjectMcp: invoke<() => ProjectMcpPlan>('project-mcp-setup', 'panel'),
    applyProjectMcp: invoke<(request: ProjectMcpApplyRequest) => ProjectMcpSetupSummary>('project-mcp-apply', 'panel'),
    listProjectMcp: invoke<() => ProjectMcpRegistrySnapshot>('project-mcp-list', 'panel'),
    removeProjectMcp: invoke<(projectPath: string) => ProjectMcpRemovalSummary>('project-mcp-remove', 'panel'),
    forgetProjectMcp: invoke<(projectPath: string) => { ok: boolean; removed: boolean; error?: string }>('project-mcp-forget', 'panel'),
  },
  integrations: {
    testIntegration: invoke<(source: AgentSource) => {
        ok: boolean
        verifiedAt?: number
        error?: string
      }>('test-integration', 'panel'),
    installIntegrations: invoke<(target?: 'opencode' | 'codex' | 'claude' | 'claudeCode') => { ok: boolean; error?: string }>('install-integrations', 'panel'),
    uninstallIntegrations: invoke<(target?: 'opencode' | 'codex' | 'claude' | 'claudeCode' | 'all') => { ok: boolean; error?: string }>('uninstall-integrations', 'panel'),
  },
  pets: {
    loadPets: invoke<() => Array<{
        id: string
        displayName: string
        folder: string
        builtIn: boolean
        behaviorManifest?: PetBehaviorManifest
        pluginSkin?: PluginSkinPetSource
      }>>('load-pets', 'app'),
  },
  petAssets: {
    addCustomPet: invoke<(petData: { id: string; displayName: string }) => boolean>('add-custom-pet', 'panel'),
    renameCustomPet: invoke<(petId: string, newName: string) => PetAssetResult>('rename-custom-pet', 'panel'),
    removeCustomPet: invoke<(petId: string) => PetAssetResult>('remove-custom-pet', 'panel'),
    getCustomPetSprite: invoke<(petId: string) => string | null>('get-custom-pet-sprite', 'app'),
    importPetSprite: invoke<(petId: string, displayName: string) => PetAssetResult<string>>('import-pet-sprite', 'panel'),
    prepareImportPetZip: invoke<() => PetImportPrepareResult>('prepare-import-pet-zip', 'panel'),
    commitImportPetZip: invoke<(token: string, decision: PetImportDecision, expectedState: string) => PetImportCommitResult>('commit-import-pet-zip', 'panel'),
    cancelImportPetZip: invoke<(token: string) => boolean>('cancel-import-pet-zip', 'panel'),
  },
  windowControls: {
    publishPresentationStatus: send<(snapshot: PresentationStatusUpdate) => void>('presentation-status-update', 'pet'),
    resizeWindow: send<(width: number, height: number) => void, [{ width: number; height: number }]>('pet-resize', 'pet', (width, height) => [{ width, height }]),
    reportContentHeight: send<(height: number) => void, [{ height: number }]>('pet-content-height', 'pet', height => [{ height }]),
    setMousePassthrough: send<(ignore: boolean) => void, [{ ignore: boolean }]>('pet-mouse-passthrough', 'pet', ignore => [{ ignore }]),
    requestPetHide: send<() => void>('pet-hide-request', 'pet'),
    togglePanel: send<() => void>('panel-toggle', 'pet'),
    /** 已經開著就留著；「在面板查看」這類動作不能用切換，否則會把它關掉。 */
    openPanel: send<() => void>('panel-open', 'pet'),
    resizePanel: send<(size: { height?: number; width?: number; release?: boolean }) => void, [{ height?: number; width?: number; release?: true }]>('panel-resize', 'panel', ({ release, height, width }) => [{
      ...(release ? { release: true } : {}),
      ...(height === undefined ? {} : { height }),
      ...(width === undefined ? {} : { width }),
    }]),
    resetPanelSize: send<() => void>('panel-reset-size', 'panel'),
    setPanelBlurLock: send<(lock: { pinned?: boolean; modal?: boolean }) => void>('panel-blur-lock', 'panel'),
    hidePanel: send<() => void>('panel-hide', 'panel'),
    onPanelOpened: event<[options: { restore: boolean }]>('panel-opened', (callback, payload) => {
      callback({ restore: asRecord(payload)?.restore === true })
    }),
    onPanelOpenSettings: event<[]>('panel-open-settings'),
    quitApp: send<() => void>('pet-quit', 'app'),
    restartApp: send<() => void>('pet-restart', 'app'),
  },
}

type Groups = typeof IPC
type MemberName = { [G in keyof Groups]: keyof Groups[G] }[keyof Groups]
type MemberOf<Name extends PropertyKey> = { [G in keyof Groups]: Name extends keyof Groups[G] ? Groups[G][Name] : never }[keyof Groups]

/** `window.electronAPI`：由契約表導出，不另外維護。 */
export type ElectronAPI = { [Name in MemberName]: RendererMember<MemberOf<Name>> }
