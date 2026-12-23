import { computed, reactive, ref, watch } from 'vue'
import {
  INITIAL_PANEL_ROUTE,
  panelResizeRequest,
  reducePanelRoute,
  type PanelRouteAction,
  type PanelRouteState,
} from '#src/utils/panel-route.ts'
import { backend } from '#src/backend.ts'

export function usePanelNavigation() {
  const panelRoute = ref<PanelRouteState>(INITIAL_PANEL_ROUTE)
  const panelView = computed(() => panelRoute.value.view)
  const showWizard = computed(() => panelRoute.value.overlay === 'wizard')
  const showProjectMcpPanel = computed(() => panelRoute.value.overlay === 'mcp')

  // Pinning and modal flows suspend main's hide-on-blur.
  const panelPinned = ref(false)
  const panelModalLocks = reactive(new Set<string>())
  const panelModalOpen = computed(() => showWizard.value || showProjectMcpPanel.value || panelModalLocks.size > 0)
  watch(panelModalOpen, open => backend()?.setPanelBlurLock({ modal: open }))

  const panelOpenCount = ref(0)

  function togglePanel() {
    backend()?.togglePanel()
  }

  function openPanel() {
    backend()?.openPanel()
  }

  function setPanelPinned(pinned: boolean) {
    panelPinned.value = pinned
    backend()?.setPanelBlurLock({ pinned })
  }

  function setPanelModalLock(key: string, open: boolean) {
    if (open) panelModalLocks.add(key)
    else panelModalLocks.delete(key)
  }

  function navigatePanel(action: PanelRouteAction, options: { resize?: boolean } = {}) {
    const next = reducePanelRoute(panelRoute.value, action)
    const request = panelResizeRequest(panelRoute.value, next)
    panelRoute.value = next
    if (options.resize !== false && request) backend()?.resizePanel(request)
  }

  function closePanel() {
    const before = panelRoute.value
    navigatePanel({ type: 'close-overlay' }, { resize: false })
    backend()?.hidePanel()
    // Hide first, then drop an overlay's minimum size, so the window never visibly resizes on close.
    if (before.overlay) backend()?.resizePanel({ release: true })
  }

  const openSettings = () => navigatePanel({ type: 'open-settings' })
  const openSetupWizard = () => navigatePanel({ type: 'open-overlay', overlay: 'wizard' })
  const closeSetupWizard = () => navigatePanel({ type: 'close-overlay' })
  const openProjectMcpPanel = () => navigatePanel({ type: 'open-overlay', overlay: 'mcp' })
  const closeProjectMcpPanel = () => navigatePanel({ type: 'close-overlay' })
  const backToSessions = () => navigatePanel({ type: 'back-to-sessions' })

  // A restore keeps the previous screen (including a suspended plugin panel).
  function handlePanelOpened(options?: { restore?: boolean }) {
    panelOpenCount.value += 1
    if (options?.restore) return
    navigatePanel({ type: 'reset' }, { resize: false })
  }

  return {
    panelView,
    showWizard,
    showProjectMcpPanel,
    panelPinned,
    panelOpenCount,
    togglePanel,
    openPanel,
    setPanelPinned,
    setPanelModalLock,
    closePanel,
    openSettings,
    openSetupWizard,
    closeSetupWizard,
    openProjectMcpPanel,
    closeProjectMcpPanel,
    backToSessions,
    handlePanelOpened,
  }
}
