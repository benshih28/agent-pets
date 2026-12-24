import { computed, ref, type ComputedRef } from 'vue'
import { t } from '#src/i18n.ts'
import type { TranslationKey } from '#shared/i18n.ts'
import { lookupOwn } from '#src/utils/own-lookup.ts'
import type { PluginNotifyInput, PluginToastAction } from '#src/composables/plugin/usePluginNotify.ts'

export function pluginScope(pluginId: string): string {
  return `plugin:${pluginId}`
}

export interface PluginBusyScopes {
  busy: ComputedRef<boolean>
  isBusy(scope: string): boolean
  pluginBusy(pluginId: string): boolean
  setBusy(scope: string, on: boolean): void
}

export function createBusyScopes(): PluginBusyScopes {
  const busyCounts = ref(new Map<string, number>())
  const busy = computed(() => [...busyCounts.value.keys()].some(scope => !scope.startsWith('plugin:')))

  function isBusy(scope: string): boolean {
    return busyCounts.value.has(scope)
  }

  function pluginBusy(pluginId: string): boolean {
    return busyCounts.value.has(pluginScope(pluginId)) || busyCounts.value.has('global')
  }

  function setBusy(scope: string, on: boolean): void {
    const next = new Map(busyCounts.value)
    const count = (next.get(scope) ?? 0) + (on ? 1 : -1)
    if (count > 0) next.set(scope, count)
    else next.delete(scope)
    busyCounts.value = next
  }

  return { busy, isBusy, pluginBusy, setBusy }
}

// 以 lookupOwn 查表，`constructor` 之類的原型名稱不會被當成 key。
export const PLUGIN_ERROR_COPY = {
  disabled: 'pluginPanelUnavailable',
  host_unavailable: 'pluginCommandHostUnavailable',
  not_permitted: 'pluginCommandNotPermitted',
  rate_limited: 'pluginCommandRateLimited',
  panel_unavailable: 'pluginPanelViewUnavailable',
  panel_load_failed: 'pluginPanelViewLoadFailed',
  panel_crashed: 'pluginPanelViewCrashed',
  panel_closed: 'pluginPanelViewClosed',
  preferences_unsafe: 'pluginPreferencesUnsafe',
  plugin_service_unavailable: 'pluginServiceUnavailable',
  archive_too_large: 'pluginArchiveTooLarge',
  signature_invalid: 'pluginSignatureInvalid',
  signature_confirmation_required: 'pluginSignatureConfirmationRequired',
  invalid_archive: 'pluginInvalidArchive',
  invalid_manifest: 'pluginInvalidArchive',
  invalid_panel_theme: 'plugins.errInvalidPanelTheme',
  incompatible: 'pluginIncompatible',
  permission_reconsent_required: 'pluginReconsentRequired',
  filesystem_unsafe: 'pluginFilesystemUnsafe',
  plan_not_found: 'pluginPlanExpired',
  plugin_not_found: 'pluginNotFound',
  report_unavailable: 'pluginReportUnavailable',
  invalid_request: 'plugins.errInvalidRequest',
  secret_unavailable: 'pluginSecretUnavailable',
  secret_not_found: 'pluginSecretNotFound',
  secret_consent_required: 'pluginSecretConsentRequired',
  settings_invalid: 'pluginSettingsInvalid',
  dialog_unavailable: 'plugins.errDialogUnavailable',
  install_failed: 'plugins.errInstallFailed',
  registry_unavailable: 'plugins.errRegistryUnavailable',
  catalog_disabled: 'pluginCatalogDisabledError',
  catalog_url_invalid: 'pluginCatalogUrlInvalid',
  catalog_unavailable: 'pluginCatalogUnavailable',
  catalog_not_found: 'pluginCatalogNotFound',
  catalog_invalid: 'pluginCatalogInvalid',
  download_mismatch: 'pluginCatalogDownloadMismatch',
  signature_mismatch: 'pluginCatalogSignatureMismatch',
  plugin_not_in_catalog: 'pluginCatalogUnavailable',
  host_not_allowed: 'pluginCatalogHostNotAllowed',
} as const satisfies Record<string, TranslationKey>

export interface PluginPanelFeedback {
  notify(input: PluginNotifyInput): number
  localizedError(code: string): string
  /** 只帶錯誤碼與已清理的提示，不帶使用者輸入的值；`subject` 是失敗的插件名稱。 */
  setError(code: string, retry?: () => void, diagnostic?: string, subject?: string): void
  setStatus(text: string, action?: PluginToastAction): void
}

export function createPluginPanelFeedback(
  notify: (input: PluginNotifyInput) => number,
  maxEnabledPlugins: () => number,
): PluginPanelFeedback {
  function localizedError(code: string): string {
    if (code === 'too_many_enabled') return t('pluginTooManyEnabled', { limit: String(maxEnabledPlugins()) })
    return t(lookupOwn(PLUGIN_ERROR_COPY, code) ?? 'pluginActionFailed')
  }

  function setError(code: string, retry?: () => void, diagnostic?: string, subject?: string): void {
    notify({
      tone: 'error',
      text: subject ? t('plugins.errorNamed', { name: subject, error: localizedError(code) }) : localizedError(code),
      detail: diagnostic ? `${code}: ${diagnostic}` : code,
      action: retry ? { label: t('plugins.retry'), run: retry } : undefined,
    })
  }

  function setStatus(text: string, action?: PluginToastAction): void {
    notify({ tone: 'success', text, action })
  }

  return { notify, localizedError, setError, setStatus }
}

type PluginActionResult<Value> = { ok: true; value: Value } | { ok: false; error: string }

/**
 * 呼叫插件後端的共同骨架：忙碌旗標一定復原；後端不存在、回應失敗與丟例外都走同一個失敗出口。
 * 重入檢查留在呼叫端，因為各處的條件不同。
 */
export function createPluginActionRunner(
  setBusy: PluginBusyScopes['setBusy'],
  setError: (code: string) => void,
) {
  return async function runPluginAction<Value, Result extends PluginActionResult<Value> = PluginActionResult<Value>>(
    scope: string | null,
    call: () => Promise<Result | undefined> | undefined,
    onOk: (value: Extract<Result, { ok: true }>['value']) => unknown,
    onFail: (code: string, result?: Extract<Result, { ok: false }>) => void = setError,
  ): Promise<void> {
    if (scope !== null) setBusy(scope, true)
    try {
      const result: PluginActionResult<unknown> | undefined = await call()
      if (!result) onFail('plugin_service_unavailable')
      else if (!result.ok) onFail(result.error, result as Extract<Result, { ok: false }>)
      else await onOk(result.value as Extract<Result, { ok: true }>['value'])
    } catch {
      onFail('plugin_action_failed')
    } finally {
      if (scope !== null) setBusy(scope, false)
    }
  }
}

export type RunPluginAction = ReturnType<typeof createPluginActionRunner>
