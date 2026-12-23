import { ref, type Ref } from 'vue'
import { backend } from '#src/backend.ts'
import { locale, t } from '#src/i18n.ts'
import type { TranslationKey } from '#shared/i18n.ts'
import type { PluginBrokerDiagnostic, PluginBrokerLogEntry } from '#shared/types/plugin.ts'
import { formatDateParts } from '#src/utils/intl-format.ts'
import { lookupOwn } from '#src/utils/own-lookup.ts'
import { type PluginPanelFeedback } from '#src/composables/plugin/panel-deps.ts'
import { createLatestRequest } from '#src/utils/async-refresh.ts'

export interface PluginDiagnosticsDeps {
  selectedPluginId: Readonly<Ref<string>>
  maxEnabledPlugins(): number
  feedback: Pick<PluginPanelFeedback, 'setError'>
}

const REJECTION_REASONS = {
  not_permitted: 'plugins.reasonNotPermitted',
  rate_limited: 'plugins.reasonRateLimited',
  disabled: 'plugins.reasonDisabled',
} as const satisfies Record<string, TranslationKey>

export function usePluginDiagnostics(deps: PluginDiagnosticsDeps) {
  const { selectedPluginId, maxEnabledPlugins } = deps
  const { setError } = deps.feedback

  const logs = ref<PluginBrokerLogEntry[]>([])
  const diagnostics = ref<PluginBrokerDiagnostic[]>([])
  const diagnosticsLoad = createLatestRequest()

  async function refreshDiagnostics(pluginId = selectedPluginId.value): Promise<void> {
    const request = diagnosticsLoad.next()
    logs.value = []
    diagnostics.value = []
    if (!pluginId) return
    try {
      const result = await backend()?.getPluginDiagnostics(pluginId)
      if (!diagnosticsLoad.isCurrent(request)) return
      if (result?.ok) {
        logs.value = result.value.logs
        diagnostics.value = result.value.diagnostics
      } else if (result && !result.ok) setError(result.error)
    } catch {
      if (diagnosticsLoad.isCurrent(request)) setError('plugin_action_failed')
    }
  }

  function diagnosticTime(timestamp: number): string {
    return formatDateParts(timestamp, { hour: '2-digit', minute: '2-digit', second: '2-digit' }, locale.value)
  }

  function diagnosticCodeLabel(item: PluginBrokerDiagnostic): string {
    if (item.code === 'host_unavailable') return t('pluginHostUnavailableTitle')
    if (item.code === 'too_many_enabled') {
      if (item.method === 'plugin.tray') return t('pluginTrayOverflowDiagnostic')
      return t('pluginTooManyEnabled', { limit: String(maxEnabledPlugins()) })
    }
    return t('plugins.diagnosticRejectedHuman', { reason: t(lookupOwn(REJECTION_REASONS, item.code) ?? 'plugins.reasonOther') })
  }

  function diagnosticTechnical(item: PluginBrokerDiagnostic): string {
    return item.method ? `${item.code} · ${item.method}` : item.code
  }

  return {
    logs,
    diagnostics,
    refreshDiagnostics,
    diagnosticTime,
    diagnosticCodeLabel,
    diagnosticTechnical,
  }
}
