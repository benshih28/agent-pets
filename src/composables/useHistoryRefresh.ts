import { onMounted, onUnmounted } from 'vue'
import { backend } from '#src/backend.ts'

/**
 * 歷史更新推送後延遲重讀一次（連續推送只算最後一次）。
 * `accept` 在推送到達時判斷這次要不要排程。
 */
export function useHistoryRefresh(refresh: () => void, delayMs: number, accept: () => boolean): { cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null
  let unsubscribe: (() => void) | null = null

  function cancel(): void {
    if (timer) clearTimeout(timer)
    timer = null
  }

  onMounted(() => {
    unsubscribe = backend()?.onHistoryUpdated(() => {
      if (!accept()) return
      cancel()
      timer = setTimeout(() => { timer = null; refresh() }, delayMs)
    }) ?? null
  })
  onUnmounted(() => {
    unsubscribe?.()
    cancel()
  })

  return { cancel }
}
