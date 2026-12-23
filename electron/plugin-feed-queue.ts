import type { PluginFeedItem } from '#shared/types/plugin.ts'

export interface PluginFeedQueueEntry {
  item: PluginFeedItem
  ttlMs: number
}

/** 等待中的泡泡：依加入順序（Map 的插入順序）先進先出，id 不重複。 */
export class PluginFeedQueue {
  private readonly entries = new Map<string, PluginFeedQueueEntry>()

  get length(): number {
    return this.entries.size
  }

  push(item: PluginFeedItem, ttlMs: number): boolean {
    if (this.entries.has(item.id)) return false
    this.entries.set(item.id, { item, ttlMs })
    return true
  }

  peek(): PluginFeedItem | undefined {
    return this.entries.values().next().value?.item
  }

  last(): PluginFeedQueueEntry | undefined {
    return Array.from(this.entries.values()).at(-1)
  }

  values(): PluginFeedItem[] {
    return Array.from(this.entries.values(), entry => entry.item)
  }

  shift(): PluginFeedItem | undefined {
    const item = this.peek()
    if (item) this.entries.delete(item.id)
    return item
  }

  remove(itemId: string): boolean {
    return this.entries.delete(itemId)
  }

  clear(): void {
    this.entries.clear()
  }
}
