import { shallowRef } from 'vue'

/**
 * 「呼叫後端」的共同骨架：同一時間只跑一件、忙碌旗標一定復原、丟例外時交給呼叫端寫失敗訊息。
 * 回應內容的判讀各處不同，留在 task 裡。
 */
export function useBusyTask<K>(idle: K) {
  const busy = shallowRef<K>(idle)

  async function run(key: K, task: () => Promise<void>, onThrow: () => void): Promise<void> {
    if (busy.value !== idle) return
    busy.value = key
    try {
      await task()
    } catch {
      onThrow()
    } finally {
      busy.value = idle
    }
  }

  return { busy, run }
}
