// 鈴鐺裡的通知紀錄與已讀狀態。
import type { PluginFeedItem } from '#shared/types/plugin.ts'
import { isPluginId } from '#shared/types/id-patterns.ts'
import type { PluginFeedNotification } from './types.ts'

export const PLUGIN_FEED_MAX_PER_PLUGIN = 100
export const PLUGIN_FEED_MAX_CENTER_ITEMS = 500

export function cloneFeedItem(item: PluginFeedItem): PluginFeedItem {
  return { ...item, pluginName: { ...item.pluginName } }
}

interface CenterRecord {
  item: PluginFeedItem
  read: boolean
}

export class PluginNotificationCenter {
  private readonly center: CenterRecord[] = []
  private readonly onChanged?: (unreadCount: number) => void

  constructor(onChanged?: (unreadCount: number) => void) {
    this.onChanged = onChanged
  }

  has(itemId: string): boolean {
    return this.center.some(record => record.item.id === itemId)
  }

  add(item: PluginFeedItem): void {
    this.center.push({ item: cloneFeedItem(item), read: false })
    // 先做單一 plugin 修剪再做總量修剪：順序反過來會多刪到其他 plugin 的最舊紀錄。
    this.trimPluginOverflow(item.pluginId)
    const globalOverflow = this.center.length - PLUGIN_FEED_MAX_CENTER_ITEMS
    if (globalOverflow > 0) this.center.splice(0, globalOverflow)
    this.notify()
  }

  // 不維護 per-plugin 計數 Map：center 有多條修改路徑，同步計數容易出錯；上限只有 500，掃一次就夠。
  private trimPluginOverflow(pluginId: string): void {
    let pluginCount = 0
    for (const record of this.center) {
      if (record.item.pluginId === pluginId) pluginCount += 1
    }
    let toDrop = pluginCount - PLUGIN_FEED_MAX_PER_PLUGIN
    if (toDrop <= 0) return
    let writeIndex = 0
    for (const record of this.center) {
      if (toDrop > 0 && record.item.pluginId === pluginId) {
        toDrop -= 1
        continue
      }
      this.center[writeIndex] = record
      writeIndex += 1
    }
    this.center.length = writeIndex
  }

  markShown(itemId: string): void {
    const record = this.center.find(candidate => candidate.item.id === itemId)
    if (record) record.read = true
    this.notify()
  }

  /** 泡泡還沒被看完就消失時放回未讀。 */
  markUnread(itemId: string): void {
    const record = this.center.find(candidate => candidate.item.id === itemId)
    if (!record?.read) return
    record.read = false
    this.notify()
  }

  list(pluginId?: string): PluginFeedNotification[] {
    if (pluginId !== undefined && !isPluginId(pluginId)) return []
    return this.center
      .filter(record => pluginId === undefined || record.item.pluginId === pluginId)
      .slice()
      .reverse()
      .map(record => ({ item: cloneFeedItem(record.item), read: record.read }))
  }

  markRead(itemId: unknown): boolean {
    if (typeof itemId !== 'string' || itemId.length === 0 || itemId.length > 80) return false
    const record = this.center.find(candidate => candidate.item.id === itemId)
    if (!record || record.read) return false
    record.read = true
    this.notify()
    return true
  }

  markAllRead(pluginId?: string): number {
    if (pluginId !== undefined && !isPluginId(pluginId)) return 0
    let marked = 0
    for (const record of this.center) {
      if (!record.read && (pluginId === undefined || record.item.pluginId === pluginId)) {
        record.read = true
        marked += 1
      }
    }
    if (marked > 0) this.notify()
    return marked
  }

  clear(pluginId?: string): number {
    if (pluginId !== undefined && !isPluginId(pluginId)) return 0
    const initialCount = this.center.length
    for (let index = this.center.length - 1; index >= 0; index -= 1) {
      const record = this.center[index]
      if (record && (pluginId === undefined || record.item.pluginId === pluginId)) this.center.splice(index, 1)
    }
    const removed = initialCount - this.center.length
    if (removed > 0) this.notify()
    return removed
  }

  unreadCount(pluginId?: string): number {
    if (pluginId !== undefined && !isPluginId(pluginId)) return 0
    return this.center.filter(record => !record.read
      && (pluginId === undefined || record.item.pluginId === pluginId)).length
  }

  private notify(): void {
    try { this.onChanged?.(this.unreadCount()) } catch {}
  }
}
