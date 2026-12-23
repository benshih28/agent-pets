// 重複觸發的非同步讀取：保證舊回應不會蓋掉新狀態。

// 排隊中的呼叫立即返回，不等結尾那一次完成。
export function createQueuedRefresh<Options>(
  run: (options?: Options) => Promise<void>,
  trailing: Options,
): (options?: Options) => Promise<void> {
  let inFlight = false
  let queued = false
  return async function request(options?: Options): Promise<void> {
    if (inFlight) {
      queued = true
      return
    }
    inFlight = true
    try {
      await run(options)
    } finally {
      inFlight = false
      if (queued) {
        queued = false
        void request(trailing)
      }
    }
  }
}

// 後到的呼叫共用同一次結尾請求並等它完成；一次只有一個請求在途，舊回應不會晚於新回應寫入。
export function createCoalescedRefresh(run: () => Promise<void>): () => Promise<void> {
  let inFlight: Promise<void> | null = null
  let trailing: Promise<void> | null = null
  function start(): Promise<void> {
    const current = run().finally(() => {
      if (inFlight === current) inFlight = null
    })
    inFlight = current
    return current
  }
  return function request(): Promise<void> {
    if (!inFlight) return start()
    trailing ??= inFlight.then(() => undefined, () => undefined).then(() => {
      trailing = null
      return start()
    })
    return trailing
  }
}

export interface LatestRequest {
  next(): number
  invalidate(): void
  current(): number
  isCurrent(sequence: number): boolean
}

// 較舊的回應不得覆蓋較新的狀態。
export function createLatestRequest(): LatestRequest {
  let sequence = 0
  return {
    next: () => ++sequence,
    invalidate: () => { sequence += 1 },
    current: () => sequence,
    isCurrent: value => value === sequence,
  }
}

/**
 * 先訂閱推送再讀初始值；讀取期間來過推送，初始值就已經過期，不套用。
 * 回傳的函式停止訂閱，之後才到的回應也不再套用。
 */
export function followBackend<Value>(source: {
  subscribe: (apply: (value: Value) => void) => (() => void) | null | undefined
  load: () => Promise<Value> | undefined
  apply: (value: Value) => void
}): () => void {
  let superseded = false
  const unsubscribe = source.subscribe(value => {
    superseded = true
    source.apply(value)
  })
  void source.load()?.then(value => { if (!superseded) source.apply(value) }).catch(() => {})
  return () => {
    superseded = true
    unsubscribe?.()
  }
}
