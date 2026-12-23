// 事件佇列、丟棄策略與退避重試；不知道 SQLite，寫入與 timer 都由外部注入。
import type { AgentStatusEvent } from '#shared/types/agent.ts'
import { eventPipelineStats } from '../event-stats.ts'
import { isHeartbeatEvent } from './values.ts'

const MAX_QUEUED_EVENTS = 500
const FLUSH_RETRY_BASE_MS = 250
const FLUSH_RETRY_MAX_MS = 5000

export interface HistoryQueuedEvent { event: AgentStatusEvent, petId: string, receivedAt: number, onRecorded?: () => void }

export interface QueueTimers {
  setImmediate(callback: () => void): ReturnType<typeof setImmediate>
  clearImmediate(handle: ReturnType<typeof setImmediate>): void
  setTimeout(callback: () => void, delay: number): ReturnType<typeof setTimeout>
  clearTimeout(handle: ReturnType<typeof setTimeout>): void
}

export interface QueueCommit {
  recorded: number
  /** 提交成功後才呼叫。 */
  callbacks: Iterable<() => void>
}

export interface EventQueueDependencies {
  isOpen(): boolean
  /** 整批一次提交；丟出錯誤代表整批沒寫入。 */
  commit(items: readonly HistoryQueuedEvent[]): QueueCommit
  timers: QueueTimers
}

/** 超過上限時先丟最舊的心跳，心跳丟完才丟最舊的其他事件。 */
export function trimQueuedEvents(items: HistoryQueuedEvent[], limit: number): HistoryQueuedEvent[] {
  let excess = items.length - limit
  if (excess <= 0) return items
  const drop = new Set<number>()
  for (let i = 0; i < items.length && excess > 0; i += 1) {
    if (isHeartbeatEvent(items[i]!.event)) { drop.add(i); excess -= 1 }
  }
  eventPipelineStats.historyDroppedHeartbeats += drop.size
  if (excess > 0) {
    for (let i = 0; i < items.length && excess > 0; i += 1) {
      if (!drop.has(i)) { drop.add(i); excess -= 1; eventPipelineStats.historyDroppedEvents += 1 }
    }
  }
  return items.filter((_, i) => !drop.has(i))
}

export class EventQueue {
  private readonly deps: EventQueueDependencies
  private items: HistoryQueuedEvent[] = []
  private flushHandle: ReturnType<typeof setImmediate> | null = null
  private retryHandle: ReturnType<typeof setTimeout> | null = null
  private failures = 0

  constructor(deps: EventQueueDependencies) {
    this.deps = deps
  }

  push(item: HistoryQueuedEvent): void {
    this.items.push(item)
    if (this.items.length >= MAX_QUEUED_EVENTS) { this.flush(); return }
    if (this.flushHandle) return
    this.flushHandle = this.deps.timers.setImmediate(() => { this.flushHandle = null; this.flush() })
  }

  flush(): number {
    if (this.flushHandle) { this.deps.timers.clearImmediate(this.flushHandle); this.flushHandle = null }
    this.cancelRetry()
    if (this.items.length === 0 || !this.deps.isOpen()) return 0
    const batch = this.items
    this.items = []
    let result: QueueCommit
    try {
      result = this.deps.commit(batch)
    } catch (error) {
      console.error('History batch commit failed', error)
      this.requeue(batch)
      return 0
    }
    this.failures = 0
    for (const callback of result.callbacks) {
      try { callback() } catch {}
    }
    return result.recorded
  }

  clear(): void {
    this.items = []
    this.cancelRetry()
  }

  private cancelRetry(): void {
    if (this.retryHandle) { this.deps.timers.clearTimeout(this.retryHandle); this.retryHandle = null }
  }

  // A failed commit rolled everything back: events return to the FRONT of the queue and a backoff retry is scheduled.
  private requeue(failed: readonly HistoryQueuedEvent[]): void {
    eventPipelineStats.historyFlushFailures += 1
    eventPipelineStats.historyRequeuedEvents += failed.length
    this.items = trimQueuedEvents([...failed, ...this.items], MAX_QUEUED_EVENTS)
    this.failures += 1
    if (!this.deps.isOpen() || this.retryHandle) return
    const delay = Math.min(FLUSH_RETRY_MAX_MS, FLUSH_RETRY_BASE_MS * 2 ** Math.min(this.failures - 1, 8))
    this.retryHandle = this.deps.timers.setTimeout(() => { this.retryHandle = null; this.flush() }, delay)
    this.retryHandle.unref?.()
  }
}
