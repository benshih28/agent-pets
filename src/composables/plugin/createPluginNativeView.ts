import { nextTick, ref, type Ref } from 'vue'
import type { PluginPanelViewClosedEvent } from '#shared/types/plugin.ts'
import { backend } from '#src/backend.ts'
import { createLatestRequest } from '#src/utils/async-refresh.ts'
import { isCurrentPluginPanelViewClose } from '#src/utils/plugin-panel-view.ts'

function toBounds(rect: DOMRect) {
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
}

/** `stale`：有更新的請求，晚到的頁面已關掉，呼叫端什麼都不用做。 */
export type NativeViewOpenResult =
  | { status: 'opened' }
  | { status: 'stale' }
  | { status: 'failed'; error: string }

/**
 * 原生插件頁在畫面這端的共同狀態：open token、過期請求、版面位置回報。
 * 不註冊生命週期；何時開關、錯誤怎麼顯示由呼叫端決定。
 */
export function createPluginNativeView(elements: { frame: Ref<HTMLElement | null>; content: Ref<HTMLElement | null> }) {
  const openToken = ref(0)
  const requests = createLatestRequest()
  let observer: ResizeObserver | null = null
  let boundsFrame = 0
  let lastSentKey = ''

  function readBounds(): { frame: DOMRect; content: DOMRect } | null {
    const frame = elements.frame.value?.getBoundingClientRect()
    const content = elements.content.value?.getBoundingClientRect()
    if (!frame || !content || frame.width < 1 || frame.height < 1 || content.width < 1 || content.height < 1) return null
    return { frame, content }
  }

  function sendBounds(): void {
    const token = openToken.value
    const bounds = readBounds()
    if (!token || !bounds) return
    const frame = toBounds(bounds.frame)
    const content = toBounds(bounds.content)
    const viewport = { width: window.innerWidth, height: window.innerHeight }
    const key = `${token}|${JSON.stringify([frame, content, viewport])}`
    if (key === lastSentKey) return
    lastSentKey = key
    backend()?.setPluginPanelViewBounds(token, frame, content, viewport)
  }

  // scroll／resize／ResizeObserver 一幀內可能觸發很多次，每幀最多送一次。
  function scheduleBounds(): void {
    if (boundsFrame) return
    boundsFrame = requestAnimationFrame(() => { boundsFrame = 0; sendBounds() })
  }

  function stopTracking(): void {
    observer?.disconnect()
    observer = null
    window.removeEventListener('resize', scheduleBounds)
    window.removeEventListener('scroll', scheduleBounds, true)
    if (boundsFrame) cancelAnimationFrame(boundsFrame)
    boundsFrame = 0
    lastSentKey = ''
  }

  function startTracking(): void {
    stopTracking()
    const frame = elements.frame.value
    const content = elements.content.value
    if (!frame || !content) return
    observer = new ResizeObserver(scheduleBounds)
    observer.observe(frame)
    observer.observe(content)
    window.addEventListener('resize', scheduleBounds)
    window.addEventListener('scroll', scheduleBounds, true)
  }

  function closeNative(): void {
    const token = openToken.value
    openToken.value = 0
    if (token) backend()?.closePluginPanelView(token)
  }

  /** 開始一次新的開啟：關掉目前的原生頁，回傳「這次請求是否仍是最新的」。 */
  function beginOpen(): () => boolean {
    const sequence = requests.next()
    closeNative()
    return () => requests.isCurrent(sequence)
  }

  /** 以目前的版面開啟原生頁。 */
  async function openNative(pluginId: string, bounds: { frame: DOMRect; content: DOMRect }, isCurrent: () => boolean): Promise<NativeViewOpenResult> {
    const stale = { status: 'stale' } as const
    const failed = (error: string) => ({ status: 'failed', error }) as const
    try {
      const result = await backend()?.openPluginPanelView(pluginId, toBounds(bounds.frame), toBounds(bounds.content))
      if (!isCurrent()) {
        if (result?.ok) backend()?.closePluginPanelView(result.value.openToken)
        return stale
      }
      if (!result?.ok) return failed(result?.error || 'plugin_service_unavailable')
      openToken.value = result.value.openToken
      return { status: 'opened' }
    } catch {
      return isCurrent() ? failed('plugin_service_unavailable') : stale
    }
  }

  async function sendBoundsAfterRender(): Promise<void> {
    await nextTick()
    sendBounds()
  }

  /** 主行程已經自己關掉這一頁時回 true，並清掉 token（不再回送關閉）。 */
  function acceptClosed(event: PluginPanelViewClosedEvent, pluginId: string): boolean {
    if (!isCurrentPluginPanelViewClose(event, pluginId, openToken.value)) return false
    requests.invalidate()
    openToken.value = 0
    return true
  }

  return {
    openToken,
    readBounds,
    sendBounds,
    sendBoundsAfterRender,
    startTracking,
    stopTracking,
    beginOpen,
    openNative,
    closeNative,
    acceptClosed,
    invalidate: requests.invalidate,
  }
}
