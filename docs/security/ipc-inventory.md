# IPC 安全清單

由 `node scripts/generate-ipc-inventory.mjs --write` 從契約表 `shared/ipc/contract.ts` 產生；目前 131 個請求頻道、25 個推送頻道。preload、型別與主程序註冊都由同一張表導出，所以漏接 handler 無法編譯。

## renderer → 主程序

寄件者由 `electron/ipc/register.ts` 統一驗證：必須是可信 URL 的 main frame，且 webContents 屬於下列視窗。`invoke` 不符時拋出錯誤，`send` 不符時忽略。`tests/ipc-contract.test.mts` 對每個頻道窮舉寄件者。

handler 收到的參數型別一律是 `unknown`，沒有驗證就使用會編譯失敗；驗證規則寫在 `electron/ipc/` 對應的檔案，並由各自的測試固定。

| 頻道 | 類型 | 允許的寄件者 | electronAPI | 群組 |
| --- | --- | --- | --- | --- |
| `renderer-error-report` | `send` | 寵物或設定面板 main frame | `reportRendererError` | `reliability` |
| `renderer-reload` | `send` | 寵物或設定面板 main frame | `reloadRenderer` | `reliability` |
| `diagnostics-export` | `invoke` | 設定面板 main frame | `exportDiagnostics` | `reliability` |
| `session-snapshot-get` | `invoke` | 寵物或設定面板 main frame | `getSessionSnapshot` | `reliability` |
| `server-health-get` | `invoke` | 寵物或設定面板 main frame | `getServerHealth` | `reliability` |
| `server-health-retry` | `invoke` | 設定面板 main frame | `retryServerHealth` | `reliability` |
| `session-jump` | `invoke` | 寵物或設定面板 main frame | `runSessionJump` | `sessionJump` |
| `panel-theme-state-get` | `invoke` | 設定面板 main frame | `getPanelThemeState` | `panelTheme` |
| `panel-theme-appearance-set` | `send` | 設定面板 main frame | `setPanelThemeAppearance` | `panelTheme` |
| `panel-theme-slot-set` | `invoke` | 設定面板 main frame | `setPanelThemeSlot` | `panelTheme` |
| `panel-theme-user-image-import` | `invoke` | 設定面板 main frame | `importPanelThemeUserImage` | `panelTheme` |
| `panel-theme-user-image-clear` | `invoke` | 設定面板 main frame | `clearPanelThemeUserImage` | `panelTheme` |
| `panel-theme-user-image-options-set` | `invoke` | 設定面板 main frame | `setPanelThemeUserImageOptions` | `panelTheme` |
| `panel-theme-pet-status-get` | `invoke` | 寵物視窗 main frame | `getPetStatusTheme` | `panelTheme` |
| `panel-theme-validate` | `invoke` | 設定面板 main frame | `validatePanelTheme` | `userPanelTheme` |
| `panel-theme-user-list` | `invoke` | 設定面板 main frame | `listUserPanelThemes` | `userPanelTheme` |
| `panel-theme-user-create` | `invoke` | 設定面板 main frame | `createUserPanelTheme` | `userPanelTheme` |
| `panel-theme-user-update` | `invoke` | 設定面板 main frame | `updateUserPanelTheme` | `userPanelTheme` |
| `panel-theme-user-rename` | `invoke` | 設定面板 main frame | `renameUserPanelTheme` | `userPanelTheme` |
| `panel-theme-user-duplicate` | `invoke` | 設定面板 main frame | `duplicateUserPanelTheme` | `userPanelTheme` |
| `panel-theme-user-delete` | `invoke` | 設定面板 main frame | `deleteUserPanelTheme` | `userPanelTheme` |
| `panel-theme-user-export` | `invoke` | 設定面板 main frame | `exportUserPanelTheme` | `userPanelTheme` |
| `panel-theme-user-import` | `invoke` | 設定面板 main frame | `importUserPanelTheme` | `userPanelTheme` |
| `plugin-panel-snapshot` | `invoke` | 設定面板 main frame | `getPluginPanelSnapshot` | `pluginPanelView` |
| `plugin-command-invoke` | `invoke` | 設定面板 main frame | `invokePluginCommand` | `pluginPanelView` |
| `plugin-panel-view-open` | `invoke` | 設定面板 main frame | `openPluginPanelView` | `pluginPanelView` |
| `plugin-panel-view-close` | `send` | 設定面板 main frame | `closePluginPanelView` | `pluginPanelView` |
| `plugin-panel-view-bounds` | `send` | 設定面板 main frame | `setPluginPanelViewBounds` | `pluginPanelView` |
| `plugin-panel-view-open-from-pet` | `invoke` | 寵物視窗 main frame | `openPluginPanelFromPet` | `pluginPanelView` |
| `plugin-settings-get` | `invoke` | 設定面板 main frame | `getPluginSettings` | `pluginSettings` |
| `plugin-settings-set` | `invoke` | 設定面板 main frame | `setPluginSettings` | `pluginSettings` |
| `plugin-secret-consent-get` | `invoke` | 設定面板 main frame | `getPluginSecretConsent` | `pluginSettings` |
| `plugin-secret-consent-accept` | `invoke` | 設定面板 main frame | `acceptPluginSecretConsent` | `pluginSettings` |
| `plugin-secret-set` | `invoke` | 設定面板 main frame | `setPluginSecret` | `pluginSettings` |
| `plugin-preferences-global-set` | `invoke` | 設定面板 main frame | `setPluginGlobalPreferences` | `pluginPreferences` |
| `plugin-preferences-instance-set` | `invoke` | 設定面板 main frame | `setPluginInstancePreferences` | `pluginPreferences` |
| `plugin-catalog-list` | `invoke` | 設定面板 main frame | `listPluginCatalog` | `pluginCatalog` |
| `plugin-catalog-install` | `invoke` | 設定面板 main frame | `installPluginFromCatalog` | `pluginCatalog` |
| `plugin-report-issue` | `invoke` | 設定面板 main frame | `reportInstalledPluginIssue` | `pluginCatalog` |
| `plugin-install-select` | `invoke` | 設定面板 main frame | `selectPluginArchive` | `pluginInstall` |
| `plugin-install-select-folder` | `invoke` | 設定面板 main frame | `selectPluginFolder` | `pluginInstall` |
| `plugin-install-confirm` | `invoke` | 設定面板 main frame | `installPluginPlan` | `pluginInstall` |
| `plugin-remove` | `invoke` | 設定面板 main frame | `removeInstalledPlugin` | `pluginInstall` |
| `plugin-diagnostics` | `invoke` | 設定面板 main frame | `getPluginDiagnostics` | `pluginInstall` |
| `plugin-feed-unread-count` | `invoke` | 寵物或設定面板 main frame | `getPluginFeedUnreadCount` | `pluginFeed` |
| `plugin-badges-get` | `invoke` | 寵物或設定面板 main frame | `getPluginBadges` | `pluginFeed` |
| `plugin-event-source-list` | `invoke` | 設定面板 main frame | `getPluginEventSourceStatuses` | `pluginFeed` |
| `plugin-skin-fallback-notify` | `invoke` | 寵物或設定面板 main frame | `notifyPluginSkinFallback` | `pluginFeed` |
| `plugin-feed-complete` | `invoke` | 寵物視窗 main frame | `completePluginFeed` | `pluginFeed` |
| `plugin-feed-open-link` | `invoke` | 寵物或設定面板 main frame | `openPluginFeedLink` | `pluginFeed` |
| `plugin-notifications-list` | `invoke` | 設定面板 main frame | `listPluginNotifications` | `pluginFeed` |
| `plugin-notifications-read` | `invoke` | 設定面板 main frame | `markPluginNotificationRead` | `pluginFeed` |
| `plugin-notifications-read-all` | `invoke` | 設定面板 main frame | `markAllPluginNotificationsRead` | `pluginFeed` |
| `plugin-notifications-clear` | `invoke` | 設定面板 main frame | `clearPluginNotifications` | `pluginFeed` |
| `pet-drag-start` | `send` | 寵物視窗 main frame | `startDrag` | `petMotion` |
| `pet-drag-end` | `send` | 寵物視窗 main frame | `notifyDragEnd` | `petMotion` |
| `pet-window-hover` | `send` | 寵物視窗 main frame | `notifyPetHover` | `petMotion` |
| `shimeji-walk-step` | `send` | 寵物視窗 main frame | `shimejiWalkStep` | `petMotion` |
| `pet-context-menu` | `send` | 寵物視窗 main frame | `showPetContextMenu` | `petContextMenu` |
| `pet-window-mode-set` | `invoke` | 寵物或設定面板 main frame | `setPetWindowMode` | `desktop` |
| `pet-window-mode-init` | `invoke` | 寵物或設定面板 main frame | `initializePetWindowMode` | `desktop` |
| `desktop-preferences-init` | `invoke` | 寵物或設定面板 main frame | `initializeDesktopPreferences` | `desktop` |
| `desktop-open-login-items-settings` | `invoke` | 設定面板 main frame | `openLoginItemsSettings` | `desktop` |
| `desktop-preferences-set` | `invoke` | 設定面板 main frame | `setDesktopPreferences` | `desktop` |
| `power-save-state` | `invoke` | 寵物或設定面板 main frame | `getPowerSaveState` | `desktop` |
| `onboarding-get` | `invoke` | 寵物或設定面板 main frame | `getOnboardingState` | `onboarding` |
| `onboarding-update` | `invoke` | 寵物或設定面板 main frame | `updateOnboardingState` | `onboarding` |
| `app-update-get` | `invoke` | 設定面板 main frame | `getAppUpdateState` | `appUpdate` |
| `app-update-set-enabled` | `invoke` | 設定面板 main frame | `setAppUpdateEnabled` | `appUpdate` |
| `app-update-check` | `invoke` | 設定面板 main frame | `checkAppUpdate` | `appUpdate` |
| `app-update-open-release` | `invoke` | 設定面板 main frame | `openAppUpdateRelease` | `appUpdate` |
| `progression-init` | `invoke` | 寵物或設定面板 main frame | `initializeProgression` | `progression` |
| `progression-set-pet` | `invoke` | 寵物或設定面板 main frame | `setProgressionPet` | `progression` |
| `achievements-init` | `invoke` | 寵物或設定面板 main frame | `initializeAchievements` | `progression` |
| `progression-insights` | `invoke` | 寵物或設定面板 main frame | `getProgressionInsights` | `progression` |
| `growth-reset-arm` | `invoke` | 設定面板 main frame | `armGrowthReset` | `growthMaintenance` |
| `growth-reset` | `invoke` | 設定面板 main frame | `resetGrowth` | `growthMaintenance` |
| `db-maintenance-run` | `invoke` | 設定面板 main frame | `runDbMaintenance` | `growthMaintenance` |
| `permission-requests-init` | `invoke` | 寵物或設定面板 main frame | `initializePermissionRequests` | `permission` |
| `permission-decide` | `invoke` | 寵物或設定面板 main frame | `decidePermission` | `permission` |
| `permission-shown` | `send` | 寵物視窗 main frame | `reportShownPermission` | `permission` |
| `permission-audit-list` | `invoke` | 設定面板 main frame | `listPermissionAudit` | `permission` |
| `permission-audit-clear` | `invoke` | 設定面板 main frame | `clearPermissionAudit` | `permission` |
| `integration-status` | `invoke` | 寵物或設定面板 main frame | `checkIntegration` | `adapters` |
| `adapter-diagnose` | `invoke` | 設定面板 main frame | `diagnoseAdapter` | `adapters` |
| `adapter-install` | `invoke` | 設定面板 main frame | `installAdapter` | `adapters` |
| `adapter-uninstall` | `invoke` | 設定面板 main frame | `uninstallAdapter` | `adapters` |
| `quota-usage` | `invoke` | 寵物或設定面板 main frame | `getQuotaUsage` | `quota` |
| `history-summary` | `invoke` | 設定面板 main frame | `getHistorySummary` | `history` |
| `history-usage-blocks` | `invoke` | 設定面板 main frame | `getUsageBlocks` | `history` |
| `history-sessions` | `invoke` | 設定面板 main frame | `listHistorySessions` | `history` |
| `history-session-detail` | `invoke` | 設定面板 main frame | `getHistorySessionDetail` | `history` |
| `history-clear` | `invoke` | 設定面板 main frame | `clearHistory` | `history` |
| `history-export` | `invoke` | 設定面板 main frame | `exportHistory` | `history` |
| `history-reveal-export` | `invoke` | 設定面板 main frame | `revealHistoryExport` | `history` |
| `project-pets-list` | `invoke` | 設定面板 main frame | `listProjectPets` | `projectPets` |
| `project-pets-pick` | `invoke` | 設定面板 main frame | `pickProjectPet` | `projectPets` |
| `project-pets-bind` | `invoke` | 設定面板 main frame | `setProjectPetBinding` | `projectPets` |
| `project-pets-archive` | `invoke` | 設定面板 main frame | `archiveProjectPet` | `projectPets` |
| `project-pets-get-enabled` | `invoke` | 設定面板 main frame | `getProjectPetsEnabled` | `projectPets` |
| `project-pets-set-enabled` | `invoke` | 設定面板 main frame | `setProjectPetsEnabled` | `projectPets` |
| `project-mcp-setup` | `invoke` | 設定面板 main frame | `setupProjectMcp` | `projectMcp` |
| `project-mcp-apply` | `invoke` | 設定面板 main frame | `applyProjectMcp` | `projectMcp` |
| `project-mcp-list` | `invoke` | 設定面板 main frame | `listProjectMcp` | `projectMcp` |
| `project-mcp-remove` | `invoke` | 設定面板 main frame | `removeProjectMcp` | `projectMcp` |
| `project-mcp-forget` | `invoke` | 設定面板 main frame | `forgetProjectMcp` | `projectMcp` |
| `test-integration` | `invoke` | 設定面板 main frame | `testIntegration` | `integrations` |
| `install-integrations` | `invoke` | 設定面板 main frame | `installIntegrations` | `integrations` |
| `uninstall-integrations` | `invoke` | 設定面板 main frame | `uninstallIntegrations` | `integrations` |
| `load-pets` | `invoke` | 寵物或設定面板 main frame | `loadPets` | `pets` |
| `add-custom-pet` | `invoke` | 設定面板 main frame | `addCustomPet` | `petAssets` |
| `rename-custom-pet` | `invoke` | 設定面板 main frame | `renameCustomPet` | `petAssets` |
| `remove-custom-pet` | `invoke` | 設定面板 main frame | `removeCustomPet` | `petAssets` |
| `get-custom-pet-sprite` | `invoke` | 寵物或設定面板 main frame | `getCustomPetSprite` | `petAssets` |
| `import-pet-sprite` | `invoke` | 設定面板 main frame | `importPetSprite` | `petAssets` |
| `prepare-import-pet-zip` | `invoke` | 設定面板 main frame | `prepareImportPetZip` | `petAssets` |
| `commit-import-pet-zip` | `invoke` | 設定面板 main frame | `commitImportPetZip` | `petAssets` |
| `cancel-import-pet-zip` | `invoke` | 設定面板 main frame | `cancelImportPetZip` | `petAssets` |
| `presentation-status-update` | `send` | 寵物視窗 main frame | `publishPresentationStatus` | `windowControls` |
| `pet-resize` | `send` | 寵物視窗 main frame | `resizeWindow` | `windowControls` |
| `pet-content-height` | `send` | 寵物視窗 main frame | `reportContentHeight` | `windowControls` |
| `pet-mouse-passthrough` | `send` | 寵物視窗 main frame | `setMousePassthrough` | `windowControls` |
| `pet-hide-request` | `send` | 寵物視窗 main frame | `requestPetHide` | `windowControls` |
| `panel-toggle` | `send` | 寵物視窗 main frame | `togglePanel` | `windowControls` |
| `panel-open` | `send` | 寵物視窗 main frame | `openPanel` | `windowControls` |
| `panel-resize` | `send` | 設定面板 main frame | `resizePanel` | `windowControls` |
| `panel-reset-size` | `send` | 設定面板 main frame | `resetPanelSize` | `windowControls` |
| `panel-blur-lock` | `send` | 設定面板 main frame | `setPanelBlurLock` | `windowControls` |
| `panel-hide` | `send` | 設定面板 main frame | `hidePanel` | `windowControls` |
| `pet-quit` | `send` | 寵物或設定面板 main frame | `quitApp` | `windowControls` |
| `pet-restart` | `send` | 寵物或設定面板 main frame | `restartApp` | `windowControls` |

## 主程序 → renderer

| 頻道 | electronAPI | 群組 |
| --- | --- | --- |
| `server-health-changed` | `onServerHealthChanged` | `reliability` |
| `agent-status-event` | `onAgentStatusEvent` | `agentEvents` |
| `presentation-intent` | `onPresentationIntent` | `agentEvents` |
| `panel-theme-pet-status-changed` | `onPetStatusThemeChanged` | `panelTheme` |
| `panel-theme-changed` | `onPanelThemeChanged` | `panelTheme` |
| `plugin-panel-view-closed` | `onPluginPanelViewClosed` | `pluginPanelView` |
| `plugin-feed-item` | `onPluginFeedItem` | `pluginFeed` |
| `plugin-feed-unread-count` | `onPluginFeedUnreadCount` | `pluginFeed` |
| `plugin-badges-updated` | `onPluginBadgesChanged` | `pluginFeed` |
| `plugin-event-source-updated` | `onPluginEventSourceChanged` | `pluginFeed` |
| `plugin-skins-changed` | `onPluginSkinsChanged` | `pluginFeed` |
| `plugin-notifications-changed` | `onPluginNotificationsChanged` | `pluginFeed` |
| `panel-open-plugin-view` | `onPanelOpenPluginView` | `pluginFeed` |
| `pet-window-mode-updated` | `onPetWindowModeUpdated` | `desktop` |
| `power-save-state-updated` | `onPowerSaveStateUpdated` | `desktop` |
| `desktop-preferences-updated` | `onDesktopPreferencesUpdated` | `desktop` |
| `achievements-updated` | `onAchievementsUpdated` | `progression` |
| `achievement-unlocked` | `onAchievementUnlocked` | `progression` |
| `progression-updated` | `onProgressionUpdated` | `progression` |
| `progression-awarded` | `onProgressionAwarded` | `progression` |
| `permission-requests-updated` | `onPermissionRequestsUpdated` | `permission` |
| `quota-usage-updated` | `onQuotaUsageUpdated` | `quota` |
| `history-updated` | `onHistoryUpdated` | `history` |
| `panel-opened` | `onPanelOpened` | `windowControls` |
| `panel-open-settings` | `onPanelOpenSettings` | `windowControls` |

## 插件頁面與插件宿主

寄件者是不受信任的插件內容，定義在 `shared/ipc/plugin-contract.ts`，不經過視窗寄件者規則。

- `plugin-panel-api`（invoke）：只接受 main frame，再由 `PluginPanelViewController.handleApiRequest` 驗證目前 active WebContents、方法 allowlist、JSON 形狀與訊息大小；不符時回 `not_permitted`。
- `plugin-panel-theme-initial`（sendSync）：只回給目前開啟的插件頁面 main frame，其他一律回 `null`。
- `plugin-panel-theme-changed`、`plugin-panel-ui-message`（推送）：只送往目前開啟的插件頁面。
- `plugin-host-port`（postMessage）：把 MessagePort 轉移給插件宿主視窗。
