import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { createPinia, setActivePinia } from 'pinia'
import { createRenderer, defineComponent, nextTick, ref } from 'vue'
import { FakeStorage } from './support/agent-store-harness.mts'
import { installBackend } from '../src/backend.ts'
import { useBusyTask } from '../src/composables/useBusyTask.ts'
import { useHistorySessionDetail } from '../src/composables/useHistorySessionDetail.ts'
import { useHistorySessions } from '../src/composables/useHistorySessions.ts'
import { useHistorySummary } from '../src/composables/useHistorySummary.ts'
import { usePanelHostRequests } from '../src/composables/usePanelHostRequests.ts'
import { panelThemePreviewBackdrop } from '../src/composables/usePanelTheme.ts'
import { usePermissionAudit } from '../src/composables/usePermissionAudit.ts'
import { usePluginTabView } from '../src/composables/usePluginTabView.ts'
import { useProjectMcp } from '../src/composables/useProjectMcp.ts'
import { useSetupTools } from '../src/composables/useSetupTools.ts'
import { useShimejiBehavior } from '../src/composables/useShimejiBehavior.ts'
import { useUsagePolling } from '../src/composables/useUsagePolling.ts'
import type { ElectronAPI } from '#shared/ipc/contract.ts'
import type { PanelThemeCatalogEntry } from '#shared/types/panel-theme.ts'

const { createApp } = createRenderer<object, object>({
  patchProp: () => {}, insert: () => {}, remove: () => {},
  createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
  setText: () => {}, setElementText: () => {}, parentNode: () => null, nextSibling: () => null,
})

const globals = globalThis as unknown as { localStorage?: unknown; document?: unknown; window?: unknown }
globals.window ??= globalThis
Object.assign(globalThis, { addEventListener: () => {}, removeEventListener: () => {} })

interface Fake {
  calls: string[]
  listeners: Map<string, Set<(payload?: unknown) => void>>
  emit(name: string, payload?: unknown): void
  count(name: string): number
}

function fakeBackend(answers: Record<string, (...args: unknown[]) => unknown> = {}): Fake {
  const calls: string[] = []
  const listeners: Fake['listeners'] = new Map()
  installBackend(new Proxy({}, {
    get(_target, name: string) {
      return (...args: unknown[]) => {
        calls.push(name)
        if (/^on[A-Z]/.test(name)) {
          const listener = args[0] as (payload?: unknown) => void
          const set = listeners.get(name) ?? new Set()
          listeners.set(name, set.add(listener))
          return () => { set.delete(listener) }
        }
        return answers[name]?.(...args) ?? Promise.resolve(undefined)
      }
    },
  }) as ElectronAPI)
  return {
    calls,
    listeners,
    emit: (name, payload) => { for (const listener of [...(listeners.get(name) ?? [])]) listener(payload) },
    count: name => listeners.get(name)?.size ?? 0,
  }
}

function mount<T>(setup: () => T): { result: T; unmount: () => void } {
  globals.localStorage = new FakeStorage()
  globals.document = { hidden: false }
  const pinia = createPinia()
  setActivePinia(pinia)
  let result!: T
  const app = createApp(defineComponent({ setup() { result = setup(); return () => null } }))
  app.use(pinia)
  app.mount({})
  return { result, unmount: () => app.unmount() }
}

function mountWithDocument<T>(setup: () => T): { result: T; unmount: () => void } {
  const mounted = mount(() => {
    globals.document = { hidden: false, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} }
    return setup()
  })
  return mounted
}

const flush = async () => {
  for (let round = 0; round < 6; round += 1) {
    await nextTick()
    await Promise.resolve()
  }
}

afterEach(() => installBackend(undefined))

test('useBusyTask ignores re-entry, resets after a throw and reports it', async () => {
  const task = useBusyTask('')
  const { promise: pending, resolve: release } = Promise.withResolvers<void>()
  let failures = 0
  const first = task.run('a', () => pending, () => { failures += 1 })
  assert.equal(task.busy.value, 'a')
  await task.run('b', async () => assert.fail('re-entered'), () => { failures += 1 })
  release()
  await first
  await task.run('c', async () => { throw new Error('nope') }, () => { failures += 1 })
  assert.equal(task.busy.value, '')
  assert.equal(failures, 1)
})

test('without a backend the composables keep their empty state', async () => {
  const { result, unmount } = mount(() => ({
    audit: usePermissionAudit(), requests: usePanelHostRequests(() => {}), mcp: useProjectMcp(),
  }))
  await flush()
  assert.deepEqual(result.audit.auditEntries.value, [])
  assert.deepEqual(result.requests.pluginEventSourceStatuses.value, [])
  assert.deepEqual(result.mcp.projects.value, [])
  assert.notEqual(result.mcp.listError.value, '')
  unmount()
})

test('every backend subscription is released on unmount', async () => {
  const fake = fakeBackend({
    listHistorySessions: () => Promise.resolve({ items: [], nextCursor: null }),
    getPluginEventSourceStatuses: () => Promise.resolve([]),
  })
  const { unmount } = mount(() => {
    useHistorySessionDetail(() => undefined)
    useHistorySessions({ active: true, rangeDays: 7, projectId: '' })
    useHistorySummary(() => false)
    usePanelHostRequests(() => {})
    usePluginTabView(() => ({ pluginId: 'alpha', active: false, hasPanelView: true }))
    useUsagePolling(() => false)
  })
  await flush()
  assert.equal(fake.count('onHistoryUpdated'), 4)
  for (const name of ['onPanelOpenSettings', 'onPanelOpenPluginView', 'onPluginEventSourceChanged', 'onPluginPanelViewClosed']) {
    assert.equal(fake.count(name), 1, name)
  }
  unmount()
  assert.deepEqual([...fake.listeners.values()].map(set => set.size), [0, 0, 0, 0, 0])
})

test('panel host requests show plugin settings before naming the plugin', async () => {
  const fake = fakeBackend({ getPluginEventSourceStatuses: () => Promise.resolve([]) })
  const seen: string[] = []
  const { result, unmount } = mount(() => usePanelHostRequests(() => seen.push('plugins')))
  fake.emit('onPanelOpenPluginView', 'alpha')
  assert.deepEqual([seen, result.requestedPluginViewId.value, result.pluginViewRequestNonce.value], [['plugins'], 'alpha', 1])
  fake.emit('onPanelOpenSettings')
  assert.deepEqual([result.requestedPluginViewId.value, result.pluginViewRequestNonce.value], ['', 2])
  unmount()
})

test('a pushed event source list is not overwritten by the slower initial read', async () => {
  let answer!: (value: unknown) => void
  const fake = fakeBackend({ getPluginEventSourceStatuses: () => new Promise(resolve => { answer = resolve }) })
  const { result, unmount } = mount(() => usePanelHostRequests(() => {}))
  fake.emit('onPluginEventSourceChanged', ['pushed'])
  answer(['stale'])
  await flush()
  assert.deepEqual(result.pluginEventSourceStatuses.value, ['pushed'])
  unmount()
})

test('a session detail answer for a previous selection is dropped', async () => {
  const pending = new Map<string, (value: unknown) => void>()
  fakeBackend({ getHistorySessionDetail: id => new Promise(resolve => pending.set(id as string, resolve)) })
  const selected = ref<string | undefined>('first')
  const { result, unmount } = mount(() => useHistorySessionDetail(() => selected.value))
  selected.value = 'second'
  await flush()
  pending.get('second')!({ session: { id: 'second' } })
  pending.get('first')!({ session: { id: 'first' } })
  await flush()
  assert.deepEqual(result.detail.value, { session: { id: 'second' } })
  assert.equal(result.loading.value, false)
  unmount()
})

test('a failed session list load flags the error and stops loading', async () => {
  fakeBackend({ listHistorySessions: () => Promise.reject(new Error('down')) })
  const { result, unmount } = mount(() => useHistorySessions({ active: true, rangeDays: 7, projectId: '' }))
  await flush()
  assert.deepEqual([result.error.value, result.loading.value, result.loaded.value], [true, false, false])
  unmount()
})

test('plugin tab view closes a view that opened after the tab was left, and unregisters on unmount', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  Object.assign(globalThis, { innerWidth: 460, innerHeight: 720, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} })
  globals.window = globalThis
  let answer!: (value: unknown) => void
  const closed: unknown[] = []
  fakeBackend({
    openPluginPanelView: () => new Promise(resolve => { answer = resolve }),
    closePluginPanelView: token => { closed.push(token) },
  })
  const active = ref(true)
  const { result, unmount } = mount(() => usePluginTabView(() => ({ pluginId: 'alpha', active: active.value, hasPanelView: true })))
  const element = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) } as unknown as HTMLElement
  result.frame.value = element
  result.content.value = element
  t.mock.timers.tick(150)
  await flush()
  assert.equal(result.opening.value, true)
  active.value = false
  await flush()
  answer({ ok: true, value: { openToken: 7 } })
  await flush()
  assert.deepEqual(closed, [7])
  assert.deepEqual([result.openToken.value, result.opening.value], [0, false])
  unmount()
})

test('plugin tab view sends bounds once per change, replaces its token on reopen and reacts to its own close events', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const frames: Array<() => void> = []
  const listeners = new Map<string, () => void>()
  Object.assign(globalThis, {
    innerWidth: 460,
    innerHeight: 720,
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    cancelAnimationFrame: () => {},
    addEventListener: (type: string, listener: () => void) => { listeners.set(type, listener) },
    removeEventListener: (type: string) => { listeners.delete(type) },
    ResizeObserver: class { observe() {} disconnect() {} },
  })
  globals.window = globalThis
  let token = 0
  const sent: unknown[][] = []
  const closed: unknown[] = []
  const fake = fakeBackend({
    openPluginPanelView: () => Promise.resolve({ ok: true, value: { openToken: ++token } }),
    setPluginPanelViewBounds: (...args) => { sent.push(args) },
    closePluginPanelView: value => { closed.push(value) },
  })
  const { result, unmount } = mount(() => usePluginTabView(() => ({ pluginId: 'alpha', active: true, hasPanelView: true })))
  let width = 100
  const element = { getBoundingClientRect: () => ({ left: 1, top: 2, width, height: 50 }) } as unknown as HTMLElement
  result.frame.value = element
  result.content.value = element
  t.mock.timers.tick(150)
  await flush()
  const bounds = { x: 1, y: 2, width: 100, height: 50 }
  assert.deepEqual(sent, [[1, bounds, bounds, { width: 460, height: 720 }]])

  width = 120
  listeners.get('scroll')!()
  listeners.get('scroll')!()
  assert.equal(frames.length, 1, 'one send per frame')
  frames.shift()!()
  listeners.get('resize')!()
  frames.shift()!()
  assert.equal(sent.length, 2, 'unchanged bounds are not sent again')

  await result.openView()
  await flush()
  assert.deepEqual(closed, [1])
  assert.equal(result.openToken.value, 2)

  fake.emit('onPluginPanelViewClosed', { pluginId: 'alpha', openToken: 1, reason: 'renderer_crashed' })
  assert.equal(result.openToken.value, 2)
  fake.emit('onPluginPanelViewClosed', { pluginId: 'alpha', openToken: 2, reason: 'renderer_crashed' })
  assert.deepEqual([result.openToken.value, result.viewError.value], [0, 'panel_crashed'])
  assert.equal(listeners.has('scroll'), false)
  unmount()
  Object.assign(globalThis, { addEventListener: () => {}, removeEventListener: () => {} })
})

test('project MCP actions report a rejected call and release the busy flag', async () => {
  const fail = () => Promise.reject(new Error('down'))
  fakeBackend({ listProjectMcp: fail, setupProjectMcp: fail, removeProjectMcp: fail })
  const { result, unmount } = mount(() => useProjectMcp())
  await flush()
  assert.notEqual(result.listError.value, '')
  await result.chooseProject()
  assert.notEqual(result.setupError.value, '')
  assert.equal(result.settingUp.value, false)
  await result.removeProject({ projectPath: '/a', projectName: 'a', registeredAt: '', lastCheckedAt: '', status: 'connected', results: [] })
  assert.equal(result.removingProject.value, null)
  unmount()
})

test('a range chosen while loading is the one whose summary ends up on screen', async () => {
  const pending: Array<{ range: unknown; resolve: (value: unknown) => void; reject: (error: Error) => void }> = []
  fakeBackend({ getHistorySummary: (_project, range) => new Promise((resolve, reject) => pending.push({ range, resolve, reject })) })
  const { result, unmount } = mount(() => useHistorySummary(() => true))
  void result.refreshHistory()
  result.selectRange(90)
  pending[0].resolve({ rangeDays: 7 })
  await flush()
  assert.equal(pending[1]?.range, 90)
  pending[1].resolve({ rangeDays: 90 })
  await flush()
  assert.deepEqual(result.historySummary.value, { rangeDays: 90 })
  // 換了條件卻讀不到：舊條件的數字不能留在新條件底下。
  result.selectRange(30)
  await flush()
  pending[2].reject(new Error('down'))
  await flush()
  assert.equal(result.historySummary.value, null)
  assert.notEqual(result.historyError.value, '')
  unmount()
})

test('a battery reading never cancels the power saving the main process asked for', async () => {
  const listeners = new Map<string, () => void>()
  const removed: string[] = []
  const battery = {
    charging: false, level: 0.8,
    addEventListener: (type: string, listener: () => void) => { listeners.set(type, listener) },
    removeEventListener: (type: string) => { removed.push(type) },
  }
  let releaseBattery!: () => void
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!
  const fakeNavigator = {
    getBattery(this: unknown) {
      // 與 Chromium 相同：脫離 navigator 呼叫會失敗。
      if (this !== fakeNavigator) return Promise.reject(new TypeError('Illegal invocation'))
      return new Promise(resolve => { releaseBattery = () => resolve(battery) })
    },
  }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: fakeNavigator })
  try {
    const fake = fakeBackend({ getPowerSaveState: () => Promise.resolve(false) })
    const first = mountWithDocument(() => useShimejiBehavior())
    // 訂閱要早於任何 await，中途的推送才不會漏掉。
    assert.equal(fake.count('onPowerSaveStateUpdated'), 1)
    fake.emit('onPowerSaveStateUpdated', true)
    releaseBattery()
    await flush()
    listeners.get('levelchange')!()
    assert.equal(first.result.powerSave.value, true)
    fake.emit('onPowerSaveStateUpdated', false)
    assert.equal(first.result.powerSave.value, false)
    battery.level = 0.1
    listeners.get('levelchange')!()
    assert.equal(first.result.powerSave.value, true)
    first.unmount()

    listeners.clear()
    const second = mountWithDocument(() => useShimejiBehavior())
    second.unmount()
    releaseBattery()
    await flush()
    assert.equal(listeners.size, 0)
  } finally {
    Object.defineProperty(globalThis, 'navigator', originalNavigator)
  }
})

function setupBackend(answers: Parameters<typeof fakeBackend>[0] = {}) {
  const adapter = (id: string, source: string) => ({ id, sources: [source], testSource: source, displayName: id, installable: true, health: 'ready' })
  return fakeBackend({
    checkIntegration: () => Promise.resolve({ adapters: [adapter('claude-code', 'claude-code'), adapter('codex', 'codex')] }),
    installAdapter: () => Promise.resolve({ ok: false }),
    testIntegration: () => Promise.resolve({ ok: true, verifiedAt: 123 }),
    diagnoseAdapter: () => Promise.resolve({ ok: true, report: { checks: [] } }),
    ...answers,
  })
}

test('useSetupTools keeps local results across a refresh and clears them on reinstall', async () => {
  setupBackend()
  const { result, unmount } = mount(() => useSetupTools())
  await flush()
  assert.equal(result.loading.value, false)
  assert.deepEqual(result.tools.value.map(tool => tool.id), ['claude-code', 'codex'])

  await result.testIntegration(result.tools.value[0])
  await result.diagnoseAdapter(result.tools.value[0])
  await result.detectTools()
  assert.equal(result.tools.value[0].verifiedAt, 123)
  assert.deepEqual(result.tools.value[0].diagnosis, { checks: [] })
  assert.equal(result.tools.value[1].verifiedAt, undefined)

  await result.install('claude-code')
  assert.equal(result.tools.value[0].verifiedAt, undefined)
  assert.equal(result.tools.value[0].outcome?.action, 'failed')
  await result.install()
  assert.equal(result.tools.value[1].outcome?.action, 'failed')
  assert.notEqual(result.installSummary.value, '')
  unmount()
})

test('useSetupTools shows a real event that arrives after a refresh, and keeps it', async () => {
  const fake = setupBackend()
  const { result, unmount } = mount(() => useSetupTools())
  await flush()
  result.waitForRealEvent(result.tools.value[0])
  await result.detectTools()
  fake.emit('onAgentStatusEvent', { source: 'claude-code' })
  assert.equal(result.waitingFor.value, null)
  assert.equal(result.tools.value[0].realEvent?.source, 'claude-code')
  await result.detectTools()
  assert.equal(result.tools.value[0].realEvent?.source, 'claude-code')
  unmount()
})

test('useSetupTools forgets every earlier result once the integration is reinstalled or removed', async () => {
  const fake = setupBackend({ uninstallAdapter: async () => ({ ok: true }) })
  const { result, unmount } = mount(() => useSetupTools())
  await flush()
  const receiveEvent = () => {
    result.waitForRealEvent(result.tools.value[0])
    fake.emit('onAgentStatusEvent', { source: 'claude-code' })
    assert.equal(result.tools.value[0].realEvent?.source, 'claude-code')
  }
  receiveEvent()
  await result.install('claude-code')
  assert.equal(result.tools.value[0].realEvent, undefined)
  receiveEvent()
  result.requestRemoval('claude-code')
  await result.confirmRemoval()
  assert.equal(result.tools.value[0].realEvent, undefined)
  assert.equal(result.tools.value[0].outcome, undefined)
  unmount()
})

test('useSetupTools reports a real event timeout even when refreshed while waiting', async context => {
  setupBackend()
  const { result, unmount } = mount(() => useSetupTools())
  await flush()
  context.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  result.waitForRealEvent(result.tools.value[1])
  await result.detectTools()
  context.mock.timers.tick(31_000)
  assert.equal(result.waitingFor.value, null)
  assert.equal(result.tools.value[1].realEventTimedOut, true)
  unmount()
})

test('the preview backdrop falls back to the theme image like the applied theme does', () => {
  const url = `agent-pets://panel-theme/${'a'.repeat(32)}`
  const entry = {
    modes: {
      light: {
        userImage: { current: { url: 'https://example.com/x.png', fit: 'cover', position: 'center', blur: 0, dim: 0.8 }, overlayColor: 'rgb(255 255 255 / 1)' },
        background: { type: 'image', url, fit: 'cover', position: 'center', opacity: 1, blur: 0, overlay: { color: 'rgb(255 255 255 / 1)', opacity: 0.8 } },
      },
    },
    // 只提供背景挑選用到的欄位。
  } as unknown as PanelThemeCatalogEntry
  assert.equal(panelThemePreviewBackdrop(entry, 'light', false)?.url, url)
  assert.equal(panelThemePreviewBackdrop(entry, 'light', true), null)
})
