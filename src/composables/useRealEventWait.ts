// 只聽工具自己送出的事件，壞掉的 hook 或錯誤的 Node 路徑才不會被接收器測試蓋住。
import { onUnmounted, ref } from 'vue'
import type { AgentAdapterId, AgentSource } from '#shared/types/agent.ts'
import { backend } from '#src/backend.ts'

export const REAL_EVENT_WAIT_MS = 30_000

export interface RealEventResult {
  realEvent?: { source: AgentSource, at: number }
  realEventTimedOut?: boolean
}

export function useRealEventWait(report: (id: AgentAdapterId, result: RealEventResult) => void) {
  const waitingFor = ref<AgentAdapterId | null>(null)
  const waitRemainingMs = ref(0)
  let stopWaiting: (() => void) | null = null

  function cancel() {
    stopWaiting?.()
    stopWaiting = null
    waitingFor.value = null
  }

  function start(id: AgentAdapterId, sources: readonly AgentSource[]) {
    cancel()
    report(id, { realEvent: undefined, realEventTimedOut: false })
    waitingFor.value = id
    const deadline = Date.now() + REAL_EVENT_WAIT_MS
    waitRemainingMs.value = REAL_EVENT_WAIT_MS
    const tick = setInterval(() => {
      waitRemainingMs.value = Math.max(0, deadline - Date.now())
      if (waitRemainingMs.value === 0) {
        report(id, { realEventTimedOut: true })
        cancel()
      }
    }, 250)
    const unsubscribe = backend()?.onAgentStatusEvent((event) => {
      if (!sources.includes(event.source)) return
      if (event.originalEvent === 'AgentPetsIntegrationTest' || event.sessionId?.startsWith('agent-pets-test-')) return
      report(id, { realEvent: { source: event.source, at: Date.now() } })
      cancel()
    })
    stopWaiting = () => {
      clearInterval(tick)
      unsubscribe?.()
    }
  }

  onUnmounted(cancel)

  return { waitingFor, waitRemainingMs, start, cancel }
}
