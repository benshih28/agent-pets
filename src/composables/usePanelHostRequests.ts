import { onMounted, onUnmounted, ref } from 'vue'
import type { PluginEventSourceStatusView } from '#shared/types/plugin.ts'
import { backend } from '#src/backend.ts'
import { followBackend } from '#src/utils/async-refresh.ts'

/** 主程序對面板的要求（開設定、開某插件畫面）與插件事件來源狀態。 */
export function usePanelHostRequests(showPluginSettings: () => void) {
  const requestedPluginViewId = ref('')
  const pluginViewRequestNonce = ref(0)
  const pluginEventSourceStatuses = ref<PluginEventSourceStatusView[]>([])
  const cleanups: Array<() => void> = []

  onMounted(() => {
    const api = backend()
    const offSettings = api?.onPanelOpenSettings(() => {
      requestedPluginViewId.value = ''
      pluginViewRequestNonce.value += 1
    })
    const offPluginView = api?.onPanelOpenPluginView(pluginId => {
      showPluginSettings()
      requestedPluginViewId.value = pluginId
      pluginViewRequestNonce.value += 1
    })
    for (const off of [offPluginView, offSettings]) if (off) cleanups.push(off)
    cleanups.push(followBackend<PluginEventSourceStatusView[]>({
      subscribe: apply => api?.onPluginEventSourceChanged(apply),
      load: () => api?.getPluginEventSourceStatuses(),
      apply: statuses => { pluginEventSourceStatuses.value = statuses },
    }))
  })

  onUnmounted(() => {
    for (const cleanup of cleanups) cleanup()
  })

  return { requestedPluginViewId, pluginViewRequestNonce, pluginEventSourceStatuses }
}
