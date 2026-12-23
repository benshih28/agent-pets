import { computed, nextTick, onMounted, onUnmounted, ref, watch, type Ref } from 'vue'
import type { PluginPanelPlugin, PluginPanelViewClosedEvent } from '#shared/types/plugin.ts'
import {
  maximizedPluginPanelWindowSize,
  pluginPanelViewCloseError,
} from '#src/utils/plugin-panel-view.ts'
import { backend } from '#src/backend.ts'
import { createPluginNativeView } from '#src/composables/plugin/createPluginNativeView.ts'

export interface PluginPanelViewDeps {
  pluginById(pluginId: string): PluginPanelPlugin | null
  enabledGlobally: Readonly<Ref<boolean>>
  selectPlugin(pluginId: string): void
  setError(code: string): void
}

export function usePluginPanelView(deps: PluginPanelViewDeps) {
  const { pluginById, enabledGlobally, selectPlugin, setError } = deps

  const panelViewPluginId = ref('')
  const panelViewFrame = ref<HTMLElement | null>(null)
  const panelViewContent = ref<HTMLElement | null>(null)
  const panelViewMaximized = ref(false)
  const panelViewError = ref('')
  const panelViewPlugin = computed(() => pluginById(panelViewPluginId.value))
  const view = createPluginNativeView({ frame: panelViewFrame, content: panelViewContent })
  const { openToken: panelViewOpenToken, readBounds: readPluginPanelViewBounds, sendBounds: sendPluginPanelViewBounds } = view
  let panelViewReturnFocus: HTMLElement | null = null
  let panelViewScrollContainer: HTMLElement | null = null
  let panelViewScrollTop: number | null = null
  let panelViewResizedWindow = false
  let removePanelClosedListener: (() => void) | null = null

  // resizePanel 只送暫時的最小尺寸，不覆寫使用者調整的大小；放大過就一定要釋放，不論是誰關閉插件頁。
  async function restorePluginPanelViewMaximized(): Promise<void> {
    if (!panelViewMaximized.value) return
    panelViewMaximized.value = false
    const resized = panelViewResizedWindow
    panelViewResizedWindow = false
    if (resized) backend()?.resizePanel({ release: true })
    const scrollContainer = panelViewScrollContainer
    const scrollTop = panelViewScrollTop
    panelViewScrollContainer = null
    panelViewScrollTop = null
    await nextTick()
    if (scrollContainer?.isConnected && scrollTop !== null) scrollContainer.scrollTop = scrollTop
    sendPluginPanelViewBounds()
  }

  function setPluginPanelViewMaximized(maximized: boolean): void {
    if (!panelViewPluginId.value || panelViewMaximized.value === maximized) return
    if (!maximized) {
      void restorePluginPanelViewMaximized()
      return
    }
    panelViewScrollContainer = panelViewFrame.value?.closest<HTMLElement>('.settings-content') ?? null
    panelViewScrollTop = panelViewScrollContainer?.scrollTop ?? null
    const current = { width: window.outerWidth, height: window.outerHeight }
    const target = maximizedPluginPanelWindowSize(current, { width: window.screen.availWidth, height: window.screen.availHeight })
    if (target.width !== current.width || target.height !== current.height) {
      panelViewResizedWindow = true
      backend()?.resizePanel({ height: target.height, width: target.width })
    }
    panelViewMaximized.value = true
    void nextTick(() => sendPluginPanelViewBounds())
  }

  function togglePluginPanelViewMaximized(): void {
    setPluginPanelViewMaximized(!panelViewMaximized.value)
  }

  function onPluginPanelViewKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.defaultPrevented || !panelViewPluginId.value) return
    if (document.querySelector('[aria-modal="true"]')) return
    event.preventDefault()
    event.stopPropagation()
    if (panelViewMaximized.value) void restorePluginPanelViewMaximized()
    else closePluginPanelView()
  }

  async function openPluginPanelView(pluginId: string): Promise<void> {
    const plugin = pluginById(pluginId)
    if (!plugin?.manifest?.contributes.panelView || !plugin.preference.enabled || !enabledGlobally.value) {
      setError('disabled')
      return
    }
    if (!panelViewPluginId.value && document.activeElement instanceof HTMLElement) panelViewReturnFocus = document.activeElement
    panelViewError.value = ''
    const isCurrent = view.beginOpen()
    if (panelViewMaximized.value) await restorePluginPanelViewMaximized()
    if (!isCurrent()) return
    selectPlugin(pluginId)
    panelViewPluginId.value = pluginId
    await nextTick()
    if (!isCurrent()) return
    const bounds = readPluginPanelViewBounds()
    if (!bounds) {
      panelViewPluginId.value = ''
      setError('panel_unavailable')
      return
    }
    const opened = await view.openNative(pluginId, bounds, isCurrent)
    if (opened.status === 'failed') panelViewError.value = opened.error
    else if (opened.status === 'opened') await view.sendBoundsAfterRender()
  }

  function closePluginPanelView(): void {
    view.invalidate()
    void restorePluginPanelViewMaximized()
    panelViewPluginId.value = ''
    panelViewError.value = ''
    view.closeNative()
    const returnTo = panelViewReturnFocus
    panelViewReturnFocus = null
    void nextTick(() => {
      if (returnTo?.isConnected) returnTo.focus()
    })
  }

  function reloadPluginPanelView(): void {
    const pluginId = panelViewPluginId.value
    if (pluginId) void openPluginPanelView(pluginId)
  }

  function handlePluginPanelViewClosed(event: PluginPanelViewClosedEvent): void {
    if (!view.acceptClosed(event, panelViewPluginId.value)) return
    void restorePluginPanelViewMaximized()
    if (event.reason === 'hidden') {
      panelViewPluginId.value = ''
      return
    }
    panelViewError.value = pluginPanelViewCloseError(event.reason)
  }

  watch(panelViewPluginId, async pluginId => {
    await restorePluginPanelViewMaximized()
    view.stopTracking()
    if (!pluginId) return
    await nextTick()
    view.startTracking()
    sendPluginPanelViewBounds()
  }, { flush: 'post' })

  watch(panelViewPlugin, plugin => {
    if (!plugin) void restorePluginPanelViewMaximized()
  })

  onMounted(() => {
    window.addEventListener('keydown', onPluginPanelViewKeydown, true)
    removePanelClosedListener = backend()?.onPluginPanelViewClosed(handlePluginPanelViewClosed) ?? null
  })

  onUnmounted(() => {
    window.removeEventListener('keydown', onPluginPanelViewKeydown, true)
    removePanelClosedListener?.()
    removePanelClosedListener = null
    void restorePluginPanelViewMaximized()
    view.stopTracking()
    view.invalidate()
    if (panelViewOpenToken.value) backend()?.closePluginPanelView(panelViewOpenToken.value)
  })

  return {
    panelViewPluginId,
    panelViewOpenToken,
    panelViewFrame,
    panelViewContent,
    panelViewMaximized,
    panelViewError,
    panelViewPlugin,
    readPluginPanelViewBounds,
    sendPluginPanelViewBounds,
    openPluginPanelView,
    closePluginPanelView,
    reloadPluginPanelView,
    togglePluginPanelViewMaximized,
    handlePluginPanelViewClosed,
  }
}
