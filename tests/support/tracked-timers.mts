import { mock } from 'node:test'

export const START_TIME = Date.UTC(2026, 10, 10, 4, 0, 0)

export interface TrackedTimers {
  liveTimers(): number
  tick(ms: number): void
  restore(): void
}

/** 啟用 mock 的 setTimeout／Date，並記錄還沒觸發也沒清掉的 timer。 */
export function trackTimers(now: number = START_TIME): TrackedTimers {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now })
  const mockedSet = globalThis.setTimeout
  const mockedClear = globalThis.clearTimeout
  const live = new Set<unknown>()
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const handle = mockedSet(() => {
      live.delete(handle)
      callback(...args)
    }, ms)
    live.add(handle)
    return handle
  }) as typeof setTimeout
  globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
    live.delete(handle)
    mockedClear(handle)
  }) as typeof clearTimeout
  return {
    liveTimers: () => live.size,
    tick: ms => mock.timers.tick(ms),
    restore: () => mock.timers.reset(),
  }
}
