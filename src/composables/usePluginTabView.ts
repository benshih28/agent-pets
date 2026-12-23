import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { PluginPanelViewClosedEvent } from '#shared/types/plugin.ts'
import { backend } from '#src/backend.ts'
import { useAgentStore } from '#src/stores/agentStore.ts'
import { createPluginNativeView } from '#src/composables/plugin/createPluginNativeView.ts'
import { pluginPanelViewCloseError } from '#src/utils/plugin-panel-view.ts'

export interface PluginTabViewTarget {
  readonly pluginId: string
  readonly active: boolean
  readonly hasPanelView: boolean
}

/**
 * 分頁內原生插件面板的生命週期：開啟、以序號丟棄過期回應、追蹤版面位置、關閉。
 * `frame` 與 `content` 由畫面掛上元素。
 */
export function usePluginTabView(target: () => PluginTabViewTarget) {
  const store = useAgentStore()
  const frame = ref<HTMLElement | null>(null)
  const content = ref<HTMLElement | null>(null)
  const view = createPluginNativeView({ frame, content })
  const { openToken } = view
  const viewError = ref('')
  const opening = ref(false)
  let openTimer: ReturnType<typeof setTimeout> | null = null
  let removeClosedListener: (() => void) | null = null

  // Closes the native view first so it can never linger over other UI.
  function closeView(): void {
    view.invalidate()
    if (openTimer) clearTimeout(openTimer)
    openTimer = null
    view.stopTracking()
    opening.value = false
    view.closeNative()
  }

  async function openView(): Promise<void> {
    if (!target().hasPanelView || !target().active) return
    viewError.value = ''
    opening.value = true
    const isCurrent = view.beginOpen()
    await nextTick()
    if (!isCurrent()) return
    const bounds = view.readBounds()
    if (!bounds) { opening.value = false; viewError.value = 'panel_unavailable'; return }
    const opened = await view.openNative(target().pluginId, bounds, isCurrent)
    if (opened.status === 'stale') return
    opening.value = false
    if (opened.status === 'failed') { viewError.value = opened.error; return }
    view.startTracking()
    await view.sendBoundsAfterRender()
  }

  // Arrow-key browsing across tabs must not spin up a native view per stop.
  function scheduleOpen(): void {
    if (openTimer) clearTimeout(openTimer)
    openTimer = setTimeout(() => { openTimer = null; void openView() }, 150)
  }

  function onViewClosed(event: PluginPanelViewClosedEvent): void {
    if (!view.acceptClosed(event, target().pluginId)) return
    view.stopTracking()
    const error = pluginPanelViewCloseError(event.reason)
    // A view hidden with the panel window is reopened the next time the panel opens.
    viewError.value = error === 'hidden' ? '' : error
  }

  watch(() => [target().active, target().hasPanelView] as const, ([active, panel]) => {
    if (active && panel) scheduleOpen()
    else closeView()
  }, { immediate: true })

  watch(() => store.panelOpenCount, () => {
    if (target().active && target().hasPanelView && !openToken.value && !opening.value) scheduleOpen()
  })

  onMounted(() => {
    removeClosedListener = backend()?.onPluginPanelViewClosed(onViewClosed) ?? null
  })
  onBeforeUnmount(() => {
    closeView()
    removeClosedListener?.()
  })

  return { frame, content, openToken, viewError, opening, openView, closeView }
}
