import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { backend } from '#src/backend.ts'
import { locale, t } from '#src/i18n.ts'
import type {
  PluginBadgeView,
  PluginEventSourceStatusView,
  PluginPanelPlugin,
  PluginPanelSnapshot,
  PluginLocalizedText,
} from '#shared/types/plugin.ts'
import { isValidPetId } from '#shared/utils/pet-id.ts'
import { createSerialQueue } from '#src/composables/plugin/plugin-state-sync.ts'
import { createBusyScopes, createPluginActionRunner, createPluginPanelFeedback, pluginScope } from '#src/composables/plugin/panel-deps.ts'
import { createQueuedRefresh, followBackend } from '#src/utils/async-refresh.ts'
import { usePluginNotify } from '#src/composables/plugin/usePluginNotify.ts'
import { usePluginSettingsEditor } from '#src/composables/plugin/usePluginSettingsEditor.ts'
import { usePluginPanelView } from '#src/composables/plugin/usePluginPanelView.ts'
import { usePluginNotifications } from '#src/composables/plugin/usePluginNotifications.ts'
import { usePluginDiagnostics } from '#src/composables/plugin/usePluginDiagnostics.ts'
import { usePluginCatalog } from '#src/composables/plugin/usePluginCatalog.ts'
import { usePluginPreferences } from '#src/composables/plugin/usePluginPreferences.ts'
import { usePluginInstall } from '#src/composables/plugin/usePluginInstall.ts'
import { usePluginInstalledList, type PluginInstalledFilter } from '#src/composables/plugin/usePluginInstalledList.ts'
import { pluginDetailRequestNonce, takePluginDetailRequest, type PluginDetailRequestSection } from '#src/utils/plugin-detail-request.ts'
export type { PermissionEntryView, PermissionGroupView } from '#src/utils/plugin-permission-copy.ts'
export type { PluginInstalledFilter }

let consumedPanelRequestNonce = 0

export type PluginDetailSection = PluginDetailRequestSection

export function usePluginPanelController(props: { requestedPluginId?: string; requestNonce?: number }) {
  const snapshot = ref<PluginPanelSnapshot | null>(null)
  const notifier = usePluginNotify()
  const { busy, isBusy, pluginBusy, setBusy } = createBusyScopes()
  const enqueueSerial = createSerialQueue()
  const maxEnabledPlugins = () => snapshot.value?.preferences.resources.maxEnabledPlugins ?? 10
  const feedback = createPluginPanelFeedback(notifier.notify, maxEnabledPlugins)
  const { localizedError, setError, setStatus } = feedback
  const runPluginAction = createPluginActionRunner(setBusy, code => setError(code))

  const plugins = computed(() => snapshot.value?.plugins ?? [])
  const pluginsById = computed(() => new Map(plugins.value.map(plugin => [plugin.id, plugin])))
  function pluginById(pluginId: string): PluginPanelPlugin | null {
    return pluginsById.value.get(pluginId) ?? null
  }
  const selectedPluginId = ref('')
  const selectedPlugin = computed(() => pluginById(selectedPluginId.value))
  const detailPluginId = ref('')
  const detailSection = ref<PluginDetailSection>('overview')
  const detailPlugin = computed(() => pluginById(detailPluginId.value))
  const enabledGlobally = computed(() => snapshot.value?.preferences.pluginsEnabled ?? false)
  const onlineCatalogEnabled = computed(() => snapshot.value?.preferences.onlineCatalogEnabled ?? false)
  const dailyUpdateCheck = computed(() => snapshot.value?.preferences.dailyUpdateCheck ?? false)
  const loading = ref(false)
  const liveBadges = ref<PluginBadgeView[]>([])
  const eventSourceStatuses = ref<PluginEventSourceStatusView[]>([])
  const petOptions = ref<Array<{ id: string; displayName: string }>>([])
  let removeBadgesListener: (() => void) | null = null
  let removeEventSourceListener: (() => void) | null = null

  const {
    pluginSettings, settingsDraft, secretDrafts, settingsErrors, settingsDirty, pendingLeave, pendingSecretRemoveKey,
    pendingSecretConsentKey, guardUnsavedSettings, confirmDiscardSettings, resetSettingsDraft, resetSettingsToDefaults,
    refreshPluginSettings, settingTitle, settingValue, updateSetting, savePluginSettings, savePluginSecret,
    removePluginSecret, confirmSecretConsent,
  } = usePluginSettingsEditor({ selectedPluginId, selectedPlugin, pluginById, busy: { isBusy }, feedback, runPluginAction })

  const {
    panelViewPluginId, panelViewOpenToken, panelViewFrame, panelViewContent, panelViewMaximized, panelViewError,
    panelViewPlugin, openPluginPanelView, closePluginPanelView, reloadPluginPanelView, togglePluginPanelViewMaximized,
  } = usePluginPanelView({
    pluginById,
    enabledGlobally,
    selectPlugin: pluginId => { selectedPluginId.value = pluginId },
    setError: code => setError(code),
  })

  const {
    notifications, visibleNotifications, refreshNotifications, markNotificationRead, openNotificationLink,
    clearNotifications, markAllNotificationsRead, notificationSource,
  } = usePluginNotifications({ pluginById, feedback, dismissToast: notifier.dismiss, runPluginAction })

  const {
    logs, diagnostics, refreshDiagnostics, diagnosticTime, diagnosticCodeLabel, diagnosticTechnical,
  } = usePluginDiagnostics({ selectedPluginId, maxEnabledPlugins, feedback })

  // 順序有依賴：目錄 → 已安裝清單 → 偏好 → 安裝／移除。

  const {
    catalogItems, catalogCheckComplete, catalogLoadedAt, catalogError, catalogSearch, updatableItems, updatableIds,
    filteredCatalogItems, catalogItemFor, resetCatalog, loadPluginCatalog, ensureCatalogLoaded,
  } = usePluginCatalog({ onlineCatalogEnabled, busy: { isBusy, setBusy }, feedback })

  const {
    installedSearch, installedFilter, filteredPlugins, pluginName, pluginIconUrl, hidePluginIcon,
    displayFingerprint, pluginStatusLabel, pluginStatusTone,
  } = usePluginInstalledList({ snapshot, plugins, enabledGlobally, updatableIds })

  const {
    catalogUrlDraft, resourceFields, updateGlobalPreferences, saveCatalogUrl, restoreCatalogUrl, updateResourceLimit,
    updatePluginPreference, revokeGrantedHost, enableInstalledPlugin,
  } = usePluginPreferences({
    snapshot, plugins, enabledGlobally, busy: { setBusy }, enqueueSerial, feedback, notify: notifier.notify,
    runPluginAction,
    resetCatalog,
    refreshPanel: options => refreshPanel(options),
  })

  const {
    pendingPlan, pendingRemove, keepData, pendingPluginName, pendingPermissionSections,
    installAcknowledgements, planKindLabel, selectArchive, selectDeveloperFolder, installCatalogPlugin,
    updateAllCatalogPlugins, confirmInstall, requestRemove, confirmRemove,
  } = usePluginInstall({
    enabledGlobally, catalogLoadedAt, updatableItems, busy: { isBusy }, feedback, pluginName, runPluginAction,
    loadPluginCatalog, enableInstalledPlugin, refreshPanel: () => refreshPanel(),
  })

  const invokingCommandId = ref('')
  const pendingReportPluginId = ref('')

  function openPluginDetail(pluginId: string, section: PluginDetailSection = 'overview'): void {
    if (!pluginsById.value.has(pluginId)) return
    const open = () => {
      detailSection.value = section
      detailPluginId.value = pluginId
      selectedPluginId.value = pluginId
    }
    if (pluginId !== selectedPluginId.value) guardUnsavedSettings(open)
    else open()
  }

  function closePluginDetail(): void {
    guardUnsavedSettings(() => { detailPluginId.value = '' })
  }

  function openPluginDetailFromPanel(): void {
    const pluginId = panelViewPluginId.value
    closePluginPanelView()
    if (pluginId) openPluginDetail(pluginId)
  }

  const refreshPanel = createQueuedRefresh<{ silent?: boolean }>(async (options = {}) => {
    if (!options.silent) loading.value = true
    try {
      const result = await backend()?.getPluginPanelSnapshot()
      if (!result?.ok) {
        if (result && !result.ok) setError(result.error, () => void refreshPanel())
        else setError('plugin_service_unavailable', () => void refreshPanel())
        return
      }
      snapshot.value = result.value
      catalogUrlDraft.value = result.value.preferences.catalogUrl
      const installedIds = new Set(result.value.plugins.map(plugin => plugin.id))
      if (!installedIds.has(selectedPluginId.value)) selectedPluginId.value = ''
      if (detailPluginId.value && !installedIds.has(detailPluginId.value)) detailPluginId.value = ''
      if (pendingRemove.value && !installedIds.has(pendingRemove.value.id)) pendingRemove.value = null
      await refreshNotifications()
    } catch {
      setError('plugin_service_unavailable')
    } finally {
      if (!options.silent) loading.value = false
    }
  }, { silent: true })

  async function loadPetOptions(): Promise<void> {
    try {
      const pets = await backend()?.loadPets()
      petOptions.value = (pets ?? []).filter(pet => isValidPetId(pet.id, 64))
        .map(pet => ({
          id: pet.id,
          displayName: pet.pluginSkin
            ? `${pet.displayName || pet.id} · ${t('pluginPetFromPlugin', { name: pet.pluginSkin.pluginName })}`
            : pet.displayName || pet.id,
        }))
    } catch {
      petOptions.value = []
    }
  }

  function commandOf(plugin: PluginPanelPlugin, commandId: string) {
    return plugin.manifest?.contributes.commands?.find(command => command.id === commandId) ?? { title: { 'zh-TW': commandId, 'en-US': commandId } }
  }

  function commandTitle(command: { title: PluginLocalizedText }): string {
    return command.title[locale.value]
  }

  async function invokePluginCommand(commandId: string): Promise<void> {
    const plugin = selectedPlugin.value
    if (!plugin || invokingCommandId.value) return
    invokingCommandId.value = commandId
    await runPluginAction(null, () => backend()?.invokePluginCommand(plugin.id, commandId), () => {
      setStatus(t('plugins.commandSentNamed', { command: commandTitle(commandOf(plugin, commandId)), name: pluginName(plugin) }))
    })
    invokingCommandId.value = ''
  }

  function requestReport(pluginId: string): void {
    pendingReportPluginId.value = pluginId
  }

  async function confirmReport(): Promise<void> {
    const pluginId = pendingReportPluginId.value
    pendingReportPluginId.value = ''
    if (pluginId) await reportPluginIssue(pluginId)
  }

  async function reportPluginIssue(pluginId: string): Promise<void> {
    const scope = pluginScope(pluginId)
    if (isBusy(scope)) return
    await runPluginAction(scope, () => backend()?.reportInstalledPluginIssue(pluginId), () => setStatus(t('pluginReportOpened')))
  }

  watch(selectedPluginId, pluginId => {
    if (panelViewPluginId.value && panelViewPluginId.value !== pluginId) closePluginPanelView()
    void refreshDiagnostics(pluginId)
    void refreshPluginSettings(pluginId)
  })

  // 以模組層序號只消費一次，重新掛載才不會把已關閉的面板再開一次。
  function consumePanelRequest(): void {
    const nonce = props.requestNonce ?? 0
    if (nonce <= consumedPanelRequestNonce) return
    consumedPanelRequestNonce = nonce
    const pluginId = props.requestedPluginId
    if (!pluginId) {
      if (panelViewPluginId.value) closePluginPanelView()
      return
    }
    if (pluginsById.value.has(pluginId)) void openPluginPanelView(pluginId)
  }

  watch(() => [props.requestedPluginId, props.requestNonce] as const, consumePanelRequest)

  watch(pluginDetailRequestNonce, () => {
    if (!snapshot.value) return
    const detailRequest = takePluginDetailRequest()
    if (detailRequest) openPluginDetail(detailRequest.pluginId, detailRequest.section)
  })

  onMounted(() => {
    void refreshPanel().then(() => {
      if (dailyUpdateCheck.value) void ensureCatalogLoaded()
      consumePanelRequest()
      const detailRequest = takePluginDetailRequest()
      if (detailRequest) openPluginDetail(detailRequest.pluginId, detailRequest.section)
    })
    void loadPetOptions()
    removeBadgesListener = followBackend<PluginBadgeView[]>({
      subscribe: apply => backend()?.onPluginBadgesChanged(apply),
      load: () => backend()?.getPluginBadges(),
      apply: badges => { liveBadges.value = badges },
    })
    removeEventSourceListener = followBackend<PluginEventSourceStatusView[]>({
      subscribe: apply => backend()?.onPluginEventSourceChanged(apply),
      load: () => backend()?.getPluginEventSourceStatuses(),
      apply: statuses => { eventSourceStatuses.value = statuses },
    })
  })

  onUnmounted(() => {
    notifier.dispose()
    removeBadgesListener?.()
    removeEventSourceListener?.()
  })

  return {
    shell: {
      snapshot,
      loading,
      busy,
      isBusy,
      pluginBusy,
      localizedError,
      setStatus,
      displayFingerprint,
      refreshPanel,
      toasts: notifier.toasts,
      dismissToast: notifier.dismiss,
      runToastAction: notifier.runAction,
    },
    list: {
      plugins,
      filteredPlugins,
      installedSearch,
      installedFilter,
      selectedPlugin,
      selectedPluginId,
      enabledGlobally,
      pluginName,
      pluginIconUrl,
      hidePluginIcon,
      pluginStatusLabel,
      pluginStatusTone,
    },
    detail: {
      detailPlugin,
      detailSection,
      openPluginDetail,
      closePluginDetail,
      liveBadges,
      eventSourceStatuses,
      petOptions,
      invokingCommandId,
      commandTitle,
      invokePluginCommand,
      pendingReportPluginId,
      requestReport,
      confirmReport,
    },
    install: {
      pendingPlan,
      pendingRemove,
      keepData,
      pendingPluginName,
      pendingPermissionSections,
      installAcknowledgements,
      planKindLabel,
      selectArchive,
      selectDeveloperFolder,
      confirmInstall,
      requestRemove,
      confirmRemove,
    },
    catalog: {
      catalogItems,
      catalogCheckComplete,
      catalogLoadedAt,
      catalogError,
      catalogSearch,
      catalogUrlDraft,
      filteredCatalogItems,
      onlineCatalogEnabled,
      dailyUpdateCheck,
      ensureCatalogLoaded,
      loadPluginCatalog,
      updateAllCatalogPlugins,
      catalogItemFor,
      installCatalogPlugin,
      saveCatalogUrl,
      restoreCatalogUrl,
    },
    settings: {
      pluginSettings,
      settingsDraft,
      secretDrafts,
      settingsErrors,
      settingsDirty,
      pendingLeave,
      confirmDiscardSettings,
      pendingSecretRemoveKey,
      pendingSecretConsentKey,
      resetSettingsDraft,
      resetSettingsToDefaults,
      settingTitle,
      settingValue,
      updateSetting,
      savePluginSettings,
      savePluginSecret,
      removePluginSecret,
      confirmSecretConsent,
    },
    panelView: {
      panelViewPlugin,
      panelViewOpenToken,
      panelViewFrame,
      panelViewContent,
      panelViewMaximized,
      panelViewError,
      openPluginPanelView,
      closePluginPanelView,
      reloadPluginPanelView,
      togglePluginPanelViewMaximized,
      openPluginDetailFromPanel,
    },
    diagnostics: {
      logs,
      diagnostics,
      refreshDiagnostics,
      diagnosticTime,
      diagnosticCodeLabel,
      diagnosticTechnical,
    },
    notifications: {
      notifications,
      visibleNotifications,
      markNotificationRead,
      markAllNotificationsRead,
      openNotificationLink,
      clearNotifications,
      notificationSource,
    },
    preferences: {
      resourceFields,
      updateGlobalPreferences,
      updateResourceLimit,
      updatePluginPreference,
      revokeGrantedHost,
    },
  }
}
