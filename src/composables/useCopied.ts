import { onScopeDispose, shallowRef } from 'vue'

/** 複製文字並短暫記住複製了哪一個，給按鈕顯示「已複製」。 */
export function useCopied<Key>(visibleMs: number) {
  const copied = shallowRef<Key | null>(null)
  let timer: ReturnType<typeof setTimeout> | null = null

  function reset(): void {
    if (timer) clearTimeout(timer)
    timer = null
    copied.value = null
  }

  async function copy(key: Key, text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      reset()
      return
    }
    reset()
    copied.value = key
    timer = setTimeout(reset, visibleMs)
  }

  onScopeDispose(reset)

  return { copied, copy, reset }
}
