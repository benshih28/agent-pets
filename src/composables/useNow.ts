import { onMounted, onUnmounted, ref } from 'vue'

export const NOW_INTERVAL_MS = 1000

const now = ref(Date.now())
let subscribers = 0
let timer: ReturnType<typeof setInterval> | null = null
let listening = false

function sync(): void {
  const shouldRun = subscribers > 0 && !document.hidden
  if (shouldRun && !timer) {
    now.value = Date.now()
    timer = setInterval(() => { now.value = Date.now() }, NOW_INTERVAL_MS)
  } else if (!shouldRun && timer) {
    clearInterval(timer)
    timer = null
  }
}

export function useNow() {
  onMounted(() => {
    subscribers += 1
    // 時鐘已在跑時，新掛上的元件也要拿到當下的時間。
    now.value = Date.now()
    if (!listening) {
      document.addEventListener('visibilitychange', sync)
      listening = true
    }
    sync()
  })
  onUnmounted(() => {
    subscribers -= 1
    sync()
  })
  return now
}
