import { ref, type ComputedRef, type Ref } from 'vue'
import { backend } from '#src/backend.ts'
import { t, tPlural } from '#src/i18n.ts'
import type { TranslationKey } from '#shared/i18n.ts'
import type {
  PluginGlobalPreferencesPatch, PluginPanelPlugin, PluginPanelSnapshot, PluginResourceLimits,
} from '#shared/types/plugin.ts'
import { DEFAULT_PLUGIN_CATALOG_URL } from '#shared/types/plugin-catalog.ts'
import { PLUGIN_RESOURCE_BOUNDS } from '#shared/types/plugin-resources.ts'
import { resourceValueFromInput } from '#src/utils/plugin-resource-limits.ts'
import {
  applyPreferencePatch, mergePreferencesResult, rollbackPreferencePatch, type PluginPreferencePatch,
} from '#src/composables/plugin/plugin-state-sync.ts'
import { pluginScope, type PluginBusyScopes, type PluginPanelFeedback, type RunPluginAction } from '#src/composables/plugin/panel-deps.ts'
import type { PluginNotifyInput } from '#src/composables/plugin/usePluginNotify.ts'

export interface PluginPreferencesDeps {
  snapshot: Ref<PluginPanelSnapshot | null>
  plugins: ComputedRef<PluginPanelPlugin[]>
  enabledGlobally: ComputedRef<boolean>
  busy: Pick<PluginBusyScopes, 'setBusy'>
  enqueueSerial: (scope: string, task: () => Promise<void>) => Promise<void>
  feedback: Pick<PluginPanelFeedback, 'setError'>
  runPluginAction: RunPluginAction
  notify(input: PluginNotifyInput): number
  resetCatalog(): void
  /** 以回呼傳入，避免與快照刷新互相依賴。 */
  refreshPanel(options?: { silent?: boolean }): Promise<void>
}

const RESOURCE_LABELS = [
  ['maxEnabledPlugins', 'pluginResourceMaxEnabled'],
  ['memoryMbPerPlugin', 'pluginResourceMemory'],
  ['netMaxResponseBytes', 'pluginResourceNetBytes'],
  ['netTimeoutSeconds', 'pluginResourceNetTimeout'],
  ['netRequestsPerMinute', 'pluginResourceNetRate'],
  ['storageBytesPerPlugin', 'pluginResourceStorage'],
  ['globalFeedPer10Min', 'pluginResourceGlobalFeed'],
  ['scheduleMinIntervalSeconds', 'pluginResourceSchedule'],
] as const satisfies ReadonlyArray<readonly [keyof PluginResourceLimits, TranslationKey]>

const RESOURCE_FIELDS: ReadonlyArray<{
  key: keyof PluginResourceLimits
  label: TranslationKey
  defaultValue: number
  min: number
  max: number
}> = RESOURCE_LABELS.map(([key, label]) => {
  const { default: defaultValue, min, max } = PLUGIN_RESOURCE_BOUNDS[key]
  return { key, label, defaultValue, min, max }
})
const RESOURCE_FIELD_BY_KEY = new Map(RESOURCE_FIELDS.map(field => [field.key, field]))

export function usePluginPreferences(deps: PluginPreferencesDeps) {
  const { snapshot, plugins, enabledGlobally, enqueueSerial, notify, resetCatalog, refreshPanel } = deps
  const { setBusy } = deps.busy
  const { setError } = deps.feedback
  const { runPluginAction } = deps

  const catalogUrlDraft = ref('')
  // 對外維持可變陣列型別（控制器契約），內容固定。
  const resourceFields = RESOURCE_FIELDS as Array<(typeof RESOURCE_FIELDS)[number]>

  // 串行佇列：連續修改依序生效，不會被「忙碌」丟棄。
  async function updateGlobalPreferences(patch: PluginGlobalPreferencesPatch): Promise<void> {
    await enqueueSerial('global', async () => {
      const previousCatalogUrl = snapshot.value?.preferences.catalogUrl
      const stoppedCount = patch.pluginsEnabled === false && enabledGlobally.value
        ? plugins.value.filter(plugin => plugin.preference.enabled).length
        : 0
      await runPluginAction('global', () => backend()?.setPluginGlobalPreferences(patch), preferences => {
        if (snapshot.value) mergePreferencesResult(snapshot.value, preferences)
        catalogUrlDraft.value = preferences.catalogUrl
        if (patch.pluginsEnabled === false && stoppedCount > 0) {
          notify({
            tone: 'success',
            text: tPlural('plugins.globalStopped', stoppedCount),
            durationMs: 6000,
            action: { label: t('plugins.undo'), run: () => void updateGlobalPreferences({ pluginsEnabled: true }) },
          })
        }
        if (patch.onlineCatalogEnabled === false
          || (patch.catalogUrl !== undefined && patch.catalogUrl !== previousCatalogUrl)) {
          resetCatalog()
        }
      })
    })
  }

  async function saveCatalogUrl(): Promise<void> {
    await updateGlobalPreferences({ catalogUrl: catalogUrlDraft.value })
  }

  async function restoreCatalogUrl(): Promise<void> {
    catalogUrlDraft.value = DEFAULT_PLUGIN_CATALOG_URL
    await saveCatalogUrl()
  }

  function updateResourceLimit(key: keyof PluginResourceLimits, raw: string): void {
    const field = RESOURCE_FIELD_BY_KEY.get(key)
    const value = resourceValueFromInput(key, Number(raw))
    if (!field || !Number.isSafeInteger(value) || value < field.min || value > field.max) {
      if (field) {
        notify({ tone: 'error', text: t('pluginResourceRangeInvalid', { min: String(field.min), max: String(field.max) }) })
      }
      return
    }
    void updateGlobalPreferences({ resources: { [key]: value } })
  }

  async function updatePluginPreference(pluginId: string, patch: PluginPreferencePatch): Promise<void> {
    const current = snapshot.value
    if (!current) return
    const previous = applyPreferencePatch(current, pluginId, patch)
    const scope = pluginScope(pluginId)
    setBusy(scope, true)
    try {
      await enqueueSerial(scope, () => runPluginAction(null, () => backend()?.setPluginInstancePreferences(pluginId, patch), preferences => {
        if (snapshot.value) mergePreferencesResult(snapshot.value, preferences)
        if (patch.enabled !== undefined) void refreshPanel({ silent: true })
      }, code => {
        if (snapshot.value) rollbackPreferencePatch(snapshot.value, pluginId, previous)
        setError(code)
      }))
    } finally {
      setBusy(scope, false)
    }
  }

  // 撤銷後插件再連線會重新詢問使用者。
  async function revokeGrantedHost(plugin: PluginPanelPlugin, host: string): Promise<void> {
    const previous = [...plugin.preference.grantedHosts]
    await updatePluginPreference(plugin.id, {
      grantedHosts: previous.filter(item => item !== host),
    })
    if (plugin.preference.grantedHosts.includes(host)) return
    notify({
      tone: 'success',
      text: t('plugins.hostRevoked', { host }),
      durationMs: 5000,
      action: { label: t('plugins.undo'), run: () => void updatePluginPreference(plugin.id, { grantedHosts: previous }) },
    })
  }

  async function enableInstalledPlugin(pluginId: string): Promise<void> {
    if (!enabledGlobally.value) await updateGlobalPreferences({ pluginsEnabled: true })
    await updatePluginPreference(pluginId, { enabled: true })
  }

  return {
    catalogUrlDraft,
    resourceFields,
    updateGlobalPreferences,
    saveCatalogUrl,
    restoreCatalogUrl,
    updateResourceLimit,
    updatePluginPreference,
    revokeGrantedHost,
    enableInstalledPlugin,
  }
}
