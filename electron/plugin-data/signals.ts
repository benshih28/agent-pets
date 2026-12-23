import type { PluginDataTopic } from '#shared/types/plugin-data.ts'

/** 插件收到通知通常就會重讀；用量每次重讀都要重新加總，所以間隔較長，也不會超過讀取次數上限。 */
export const PLUGIN_DATA_SIGNAL_INTERVAL_MS: Readonly<Record<PluginDataTopic, number>> = Object.freeze({ usage: 5_000, quota: 1_000, turns: 1_000 })

export interface PluginDataSignals {
  changed(topic: PluginDataTopic): void
  dispose(): void
}

/** 第一次變動起算一段時間後送出一次；期間的變動都在送出之前，所以收到後重讀一定看得到。 */
export function createPluginDataSignals(send: (topic: PluginDataTopic) => void): PluginDataSignals {
  const pending = new Map<PluginDataTopic, ReturnType<typeof setTimeout>>()
  return {
    changed: topic => {
      if (pending.has(topic)) return
      const timer = setTimeout(() => {
        pending.delete(topic)
        send(topic)
      }, PLUGIN_DATA_SIGNAL_INTERVAL_MS[topic])
      timer.unref?.()
      pending.set(topic, timer)
    },
    dispose: () => {
      for (const timer of pending.values()) clearTimeout(timer)
      pending.clear()
    },
  }
}
