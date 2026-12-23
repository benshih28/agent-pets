import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { fakeElectronAPI, type ApiCall, type ApiOverrides } from './fake-electron-api.mts'
import { trackTimers } from './tracked-timers.mts'

export class FakeStorage {
  readonly values = new Map<string, string>()
  readonly writes: Array<[string, string]> = []
  get length(): number { return this.values.size }
  key(index: number): string | null { return [...this.values.keys()].at(index) ?? null }
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  setItem(key: string, value: string): void {
    this.values.set(key, String(value))
    this.writes.push([key, String(value)])
  }
  removeItem(key: string): void { this.values.delete(key) }
  clear(): void { this.values.clear() }
}

interface Globals {
  window?: unknown
  localStorage?: unknown
  electronAPI?: unknown
}

const globals = globalThis as unknown as Globals
globals.window = globalThis

const { useAgentStore } = await import('../../src/stores/agentStore.ts')
const { installWindowBackend } = await import('../../src/backend.ts')

export type AgentStore = ReturnType<typeof useAgentStore>

export interface AgentStoreHarness {
  store: AgentStore
  storage: FakeStorage
  calls: ApiCall[]
  liveTimers(): number
  tick(ms: number): void
  flush(): Promise<void>
  dispose(): void
}

export function createAgentStoreHarness(options: {
  storage?: Record<string, string>
  api?: ApiOverrides | null
  now?: number
} = {}): AgentStoreHarness {
  const timers = trackTimers(options.now)

  const storage = new FakeStorage()
  for (const [key, value] of Object.entries(options.storage ?? {})) storage.values.set(key, value)
  globals.localStorage = storage

  const fake = fakeElectronAPI(options.api ?? {})
  globals.electronAPI = options.api === null ? undefined : fake.api

  installWindowBackend()
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useAgentStore()

  return {
    store,
    storage,
    calls: fake.calls,
    liveTimers: timers.liveTimers,
    tick: timers.tick,
    flush: async () => {
      await nextTick()
      await Promise.resolve()
    },
    dispose: () => {
      store.$dispose()
      timers.restore()
      globals.electronAPI = undefined
      installWindowBackend()
      globals.localStorage = undefined
    },
  }
}
