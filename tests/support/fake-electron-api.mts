export interface ApiCall { name: string; args: unknown[] }

export type ApiOverrides = Record<string, (...args: never[]) => unknown>

export interface FakeElectronAPI {
  api: object
  calls: ApiCall[]
  callsOf(name: string): ApiCall[]
  liveSubscriptions(): number
  emit(name: string, payload?: unknown): void
}

/** 記錄每次呼叫；沒有覆寫的 `onXxx` 當成訂閱（回傳取消函式），其他回傳 `Promise<undefined>`。 */
export function fakeElectronAPI(overrides: ApiOverrides = {}): FakeElectronAPI {
  const calls: ApiCall[] = []
  const subscriptions = new Map<string, Set<(payload: unknown) => void>>()
  const api = new Proxy({}, {
    get(_target, name) {
      if (typeof name !== 'string') return undefined
      return (...args: unknown[]) => {
        calls.push({ name, args })
        const override = overrides[name] as ((...values: unknown[]) => unknown) | undefined
        if (override) return override(...args)
        if (!/^on[A-Z]/.test(name)) return Promise.resolve(undefined)
        const handler = args[0] as (payload: unknown) => void
        const set = subscriptions.get(name) ?? new Set()
        set.add(handler)
        subscriptions.set(name, set)
        return () => { set.delete(handler) }
      }
    },
  })
  return {
    api,
    calls,
    callsOf: name => calls.filter(call => call.name === name),
    liveSubscriptions: () => [...subscriptions.values()].reduce((sum, set) => sum + set.size, 0),
    emit: (name, payload) => { for (const handler of [...(subscriptions.get(name) ?? [])]) handler(payload) },
  }
}
