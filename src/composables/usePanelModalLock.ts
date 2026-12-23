import { onScopeDispose, watch } from 'vue'
import { useAgentStore } from '#src/stores/agentStore.ts'

/** 對話框開著時讓面板失焦不自動隱藏；元件消失時一定釋放。 */
export function usePanelModalLock(key: string, open: () => boolean): void {
  const store = useAgentStore()
  watch(open, value => store.setPanelModalLock(key, value), { immediate: true })
  onScopeDispose(() => store.setPanelModalLock(key, false))
}
