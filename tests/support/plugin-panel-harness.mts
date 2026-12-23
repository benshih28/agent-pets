import { createRenderer, defineComponent, nextTick, reactive } from 'vue'
import type {
  PluginPanelPlugin,
  PluginPanelSnapshot,
  PluginPreferences,
} from '#shared/types/plugin.ts'
import { DEFAULT_PLUGIN_PREFERENCES, DEFAULT_PLUGIN_RESOURCES } from '../../electron/plugin-preferences.ts'
import { fakeElectronAPI, type ApiCall, type ApiOverrides } from './fake-electron-api.mts'
import { trackTimers } from './tracked-timers.mts'

interface Rect { left: number; top: number; width: number; height: number }

export class FakeHTMLElement {
  isConnected = true
  scrollTop = 0
  focusCount = 0
  name: string
  rect: Rect
  scrollParent: FakeHTMLElement | null
  constructor(name: string, rect: Rect = { left: 0, top: 0, width: 0, height: 0 }, scrollParent: FakeHTMLElement | null = null) {
    this.name = name
    this.rect = rect
    this.scrollParent = scrollParent
  }
  getBoundingClientRect(): DOMRect {
    const { left, top, width, height } = this.rect
    return { left, top, width, height, x: left, y: top, right: left + width, bottom: top + height, toJSON: () => ({}) } as DOMRect
  }
  closest(): FakeHTMLElement | null { return this.scrollParent }
  focus(): void {
    this.focusCount += 1
    fakeDocument.activeElement = this
  }
}

interface Listener { fn: (event: unknown) => void; capture: boolean }

class FakeWindow {
  electronAPI: unknown = undefined
  innerWidth = 460
  innerHeight = 720
  outerWidth = 460
  outerHeight = 720
  screen = { availWidth: 1512, availHeight: 944 }
  readonly listeners = new Map<string, Listener[]>()
  addEventListener(type: string, fn: (event: unknown) => void, capture?: boolean): void {
    const list = this.listeners.get(type) ?? []
    if (!list.some(item => item.fn === fn && item.capture === Boolean(capture))) list.push({ fn, capture: Boolean(capture) })
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: (event: unknown) => void, capture?: boolean): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter(item => !(item.fn === fn && item.capture === Boolean(capture))))
  }
  count(type: string): number { return this.listeners.get(type)?.length ?? 0 }
  dispatch(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener.fn(event)
  }
}

const fakeDocument = {
  activeElement: null as FakeHTMLElement | null,
  modalOpen: false,
  documentElement: { lang: '' },
  querySelector(selector: string): object | null {
    return selector === '[aria-modal="true"]' && fakeDocument.modalOpen ? {} : null
  },
}

export class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  readonly observed: unknown[] = []
  disconnected = false
  callback: () => void
  constructor(callback: () => void) {
    this.callback = callback
    FakeResizeObserver.instances.push(this)
  }
  observe(target: unknown): void { this.observed.push(target) }
  disconnect(): void { this.disconnected = true }
}

const fakeWindow = new FakeWindow()
const globals = globalThis as unknown as Record<string, unknown>
globals.window = fakeWindow
globals.document = fakeDocument
globals.HTMLElement = FakeHTMLElement
globals.ResizeObserver = FakeResizeObserver

const { usePluginPanelController } = await import('../../src/composables/usePluginPanelController.ts')
const { installWindowBackend } = await import('../../src/backend.ts')

export type PluginPanelController = ReturnType<typeof usePluginPanelController>

const renderer = createRenderer<object, object>({
  patchProp() {},
  insert() {},
  remove() {},
  createElement: () => ({}),
  createText: () => ({}),
  createComment: () => ({}),
  setText() {},
  setElementText() {},
  parentNode: () => null,
  nextSibling: () => null,
})

export function preferences(patch: Partial<PluginPreferences> = {}): PluginPreferences {
  return {
    ...DEFAULT_PLUGIN_PREFERENCES,
    pluginsEnabled: true,
    catalogUrl: 'https://catalog.example/index.json',
    resources: { ...DEFAULT_PLUGIN_RESOURCES },
    plugins: {},
    ...patch,
  }
}

export function plugin(id: string, patch: { settings?: boolean; panelView?: boolean; enabled?: boolean } = {}): PluginPanelPlugin {
  const contributes: Record<string, unknown> = {}
  if (patch.settings !== false) {
    contributes.settings = {
      type: 'object',
      properties: {
        city: { type: 'string', title: 'City', default: 'Taipei', maxLength: 20 },
        count: { type: 'number', minimum: 1, maximum: 5, default: 1 },
        token: { type: 'string', format: 'secret' },
      },
    }
  }
  if (patch.panelView !== false) contributes.panelView = { title: { 'zh-TW': id, 'en-US': id }, entry: 'panel.html' }
  return {
    id,
    currentVersion: '1.0.0',
    status: 'enabled',
    installedAt: 1,
    grantedPermissions: {},
    manifest: {
      id,
      name: { 'zh-TW': `插件 ${id}`, 'en-US': `Plugin ${id}` },
      version: '1.0.0',
      apiVersion: '1',
      author: 'Tester',
      permissions: { secrets: ['token'] },
      contributes,
    } as PluginPanelPlugin['manifest'],
    development: false,
    preference: { enabled: patch.enabled ?? true, muted: false, rateLimitPer10Min: 10, targetPetId: null, grantedHosts: [] },
  }
}

export function snapshotOf(plugins: PluginPanelPlugin[], patch: Partial<PluginPreferences> = {}): PluginPanelSnapshot {
  const prefs = preferences(patch)
  prefs.plugins = Object.fromEntries(plugins.map(item => [item.id, { ...item.preference, grantedHosts: [...item.preference.grantedHosts] }]))
  return { preferences: prefs, plugins }
}

export function ok<T>(value: T) { return { ok: true as const, value } }
export function fail(error: string) { return { ok: false as const, error } }

export interface PluginPanelHarness {
  controller: PluginPanelController
  props: { requestedPluginId?: string; requestNonce?: number }
  calls: ApiCall[]
  callsOf(name: string): ApiCall[]
  liveSubscriptions(): number
  emit(name: string, payload?: unknown): void
  window: FakeWindow
  document: typeof fakeDocument
  liveTimers(): number
  tick(ms: number): void
  flush(rounds?: number): Promise<void>
  unmount(): void
}

let mounted: { unmount(): void } | null = null

export async function mountPluginPanel(options: {
  snapshot?: PluginPanelSnapshot
  api?: ApiOverrides
  props?: { requestedPluginId?: string; requestNonce?: number }
  now?: number
} = {}): Promise<PluginPanelHarness> {
  const timers = trackTimers(options.now)

  fakeWindow.listeners.clear()
  fakeDocument.activeElement = null
  fakeDocument.modalOpen = false
  FakeResizeObserver.instances = []

  const snapshot = options.snapshot ?? snapshotOf([plugin('alpha'), plugin('beta')])
  const defaults: ApiOverrides = {
    getPluginPanelSnapshot: () => Promise.resolve(ok(structuredClone(snapshot))),
    listPluginNotifications: () => Promise.resolve(ok([])),
    loadPets: () => Promise.resolve([]),
    getPluginBadges: () => Promise.resolve([]),
    getPluginEventSourceStatuses: () => Promise.resolve([]),
    getPluginDiagnostics: () => Promise.resolve(ok({ logs: [], diagnostics: [] })),
    getPluginSettings: () => Promise.resolve(ok({ values: { city: 'Tainan', count: 2 }, secrets: { token: false } })),
  }
  const fake = fakeElectronAPI({ ...defaults, ...options.api })
  fakeWindow.electronAPI = fake.api

  installWindowBackend()

  const props = reactive<{ requestedPluginId?: string; requestNonce?: number }>({ ...options.props })
  let controller!: PluginPanelController
  const Root = defineComponent({
    setup() {
      controller = usePluginPanelController(props)
      return () => null
    },
  })
  const app = renderer.createApp(Root)
  app.mount({})
  let disposed = false
  const unmount = () => {
    if (disposed) return
    disposed = true
    app.unmount()
    timers.restore()
    fakeWindow.electronAPI = undefined
    installWindowBackend()
    mounted = null
  }
  mounted = { unmount }

  const flush = async (rounds = 6) => {
    for (let index = 0; index < rounds; index += 1) {
      await nextTick()
      await Promise.resolve()
    }
  }
  await flush()

  return {
    controller,
    props,
    calls: fake.calls,
    callsOf: fake.callsOf,
    liveSubscriptions: fake.liveSubscriptions,
    emit: fake.emit,
    window: fakeWindow,
    document: fakeDocument,
    liveTimers: timers.liveTimers,
    tick: timers.tick,
    flush,
    unmount,
  }
}

export function unmountLeftover(): void {
  mounted?.unmount()
}
