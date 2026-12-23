import assert from 'node:assert/strict'
import { checkPanelApiCall } from '../electron/plugin-panel/policy.ts'
import test from 'node:test'
import type { CancelableEvent } from '../electron/plugin-isolation.ts'
import { pluginNoEgressProxy } from '../electron/plugin-session-egress.ts'
import { fakeProxiedSession } from './support/fake-proxied-session.mts'
import {
  PluginPanelViewController,
  PLUGIN_PANEL_MESSAGE_MAX_BYTES,
  PLUGIN_PANEL_PARTITION_PREFIX,
  isPluginPanelResourceAllowed,
  type PluginPanelNativeView,
  type PluginPanelViewSession,
  type PluginPanelViewWebContents,
  type PluginPanelViewWebPreferences,
} from '../electron/plugin-panel-view.ts'
import { createPluginPanelPublicApi } from '../electron/plugin-panel-view-bridge.ts'
import { PluginUiMessageGuard } from '../electron/plugin-ui-messages.ts'
import { PLUGIN_THEME_API_VERSION, PLUGIN_THEME_TOKENS, type PluginThemeSnapshot, type PluginThemeToken } from '#shared/types/plugin-theme.ts'

const token = '123e4567-e89b-42d3-a456-426614174000'
const initialBounds = { x: 8, y: 64, width: 480, height: 360 }

function themeSnapshot(): PluginThemeSnapshot {
  const tokens = {} as Record<PluginThemeToken, string>
  for (const name of PLUGIN_THEME_TOKENS) tokens[name] = '1'
  return { apiVersion: PLUGIN_THEME_API_VERSION, mode: 'dark', tokens }
}

function fakeController(options: {
  loadURL?: (url: string, viewIndex: number) => Promise<void>
  onBlockedRequest?: (url: string) => void
  ackTimeoutMs?: number
  loadTimeoutMs?: number
  parentVisible?: boolean
  failProxyOnce?: boolean
} = {}) {
  let proxyFailed = false
  let parentVisible = options.parentVisible ?? true
  let sessionPartition = ''
  let viewOptions: { webPreferences: PluginPanelViewWebPreferences } | null = null
  let tokenSequence = 0
  let permissionRequest: ((contents: unknown, permission: string, callback: (allowed: boolean) => void) => void) | null = null
  let permissionCheck: ((...args: unknown[]) => boolean) | null = null
  let beforeRequest: ((details: { url: string; method?: string }, callback: (decision: { cancel: boolean }) => void) => void) | null = null
  let willDownload: ((event: CancelableEvent) => void) | null = null
  let openHandler: (() => { action: 'deny' }) | null = null
  const proxyConfigs: unknown[] = []
  const webrtcPolicies: string[] = []
  let removeCount = 0
  const views: Array<{
    view: PluginPanelNativeView
    listeners: Map<string, (event?: CancelableEvent) => void>
    destroyed: boolean
    loadedUrl: string
    bounds: Array<{ x: number; y: number; width: number; height: number }>
    visibility: boolean[]
  }> = []
  const addedViews: PluginPanelNativeView[] = []
  const generatedTokens: string[] = []
  const revoked: Array<{ pluginId: string; token: string }> = []
  const apiRequests: Array<{ pluginId: string; method: string }> = []
  const sentMessages: unknown[] = []
  const closedEvents: Array<{ pluginId: string; openToken: number; reason: string }> = []
  const blockedRequestUrls: string[] = []

  // Electron 對同一個 session 註冊同一個 scheme 兩次會丟錯；每個分割區各有自己的 session。
  const sessions = new Map<string, PluginPanelViewSession>()
  const cleared: string[] = []
  const createSessionFor = (): PluginPanelViewSession => {
    const registered = new Set<string>()
    const created: PluginPanelViewSession = {
    protocol: { handle: scheme => { if (registered.has(scheme)) throw new Error(`The scheme '${scheme}' has been registered before`); registered.add(scheme) } },
    webRequest: { onBeforeRequest: (_filter: { urls: string[] }, listener: typeof beforeRequest) => { beforeRequest = listener } },
    setPermissionRequestHandler: (handler: typeof permissionRequest) => { permissionRequest = handler },
    setPermissionCheckHandler: (handler: typeof permissionCheck) => { permissionCheck = handler },
    clearStorageData: async () => { cleared.push([...sessions].find(([, session]) => session === created)![0]) },
    ...fakeProxiedSession(async config => {
      if (options.failProxyOnce && !proxyFailed) { proxyFailed = true; throw new Error('proxy failed') }
      proxyConfigs.push(config)
    }),
    on: (_event: 'will-download', listener: typeof willDownload) => { willDownload = listener },
    }
    return created
  }

  const parent = {
    isDestroyed: () => false,
    isVisible: () => parentVisible,
    addChildView: (view: PluginPanelNativeView) => { addedViews.push(view) },
    removeChildView: (_view: PluginPanelNativeView) => { removeCount += 1 },
  }

  const controller = new PluginPanelViewController({
    preloadPath: '/app/plugin-ui-preload.js',
    tokensCss: ':root {}',
    getParentWindow: () => parent,
    createSession: partition => {
      sessionPartition = partition
      const existing = sessions.get(partition) ?? createSessionFor()
      sessions.set(partition, existing)
      return existing
    },
    createView: viewOptionsValue => {
      viewOptions = viewOptionsValue
      const contents: PluginPanelViewWebContents = {
        setWebRTCIPHandlingPolicy: policy => { webrtcPolicies.push(policy) },
        setWindowOpenHandler: handler => { openHandler = handler },
        on: (event: string, listener: (event: CancelableEvent) => void) => { state.listeners.set(event, listener as (event?: CancelableEvent) => void) },
        loadURL: async url => {
          state.loadedUrl = url
          await options.loadURL?.(url, views.indexOf(state))
        },
        send: (_channel, data) => { sentMessages.push(data) },
        destroy: () => { state.destroyed = true },
        isDestroyed: () => state.destroyed,
      }
      const view: PluginPanelNativeView = {
        webContents: contents,
        setBounds: bounds => { state.bounds.push(bounds) },
        setVisible: visible => { state.visibility.push(visible) },
      }
      const state = {
        view,
        listeners: new Map<string, (event?: CancelableEvent) => void>(),
        destroyed: false,
        loadedUrl: '',
        bounds: [] as Array<{ x: number; y: number; width: number; height: number }>,
        visibility: [] as boolean[],
      }
      views.push(state)
      return state.view
    },
    createToken: () => {
      tokenSequence += 1
      const value = tokenSequence === 1
        ? token
        : `123e4567-e89b-42d3-a456-${String(tokenSequence).padStart(12, '0')}`
      generatedTokens.push(value)
      return value
    },
    revokeToken: (pluginId, value) => revoked.push({ pluginId, token: value }),
    pluginRootForToken: value => generatedTokens.includes(value) ? '/plugin/sample/1.0.0' : null,
    messageGuard: new PluginUiMessageGuard(() => 10),
    onApiRequest: (pluginId, request) => {
      apiRequests.push({ pluginId, method: request.method })
      return { ok: true, value: { method: request.method } }
    },
    onClosed: event => closedEvents.push(event),
    getThemeSnapshot: themeSnapshot,
    ackTimeoutMs: options.ackTimeoutMs,
    loadTimeoutMs: options.loadTimeoutMs,
    onBlockedRequest: url => {
      blockedRequestUrls.push(url)
      options.onBlockedRequest?.(url)
    },
  })

  return {
    controller,
    parent,
    setParentVisible: (visible: boolean) => { parentVisible = visible },
    get sessionPartition() { return sessionPartition },
    get sessions() { return sessions },
    get cleared() { return cleared },
    get viewOptions() { return viewOptions },
    get loadedUrl() { return views[0]?.loadedUrl ?? '' },
    get addedView() { return addedViews.at(-1) ?? null },
    get destroyed() { return views[0]?.destroyed ?? false },
    get permissionRequest() { return permissionRequest },
    get permissionCheck() { return permissionCheck },
    get beforeRequest() { return beforeRequest },
    get willDownload() { return willDownload },
    get openHandler() { return openHandler },
    proxyConfigs,
    webrtcPolicies,
    get removeCount() { return removeCount },
    get views() { return views },
    get addedViews() { return addedViews },
    get listeners() { return views[0]?.listeners ?? new Map() },
    get revoked() { return revoked },
    get apiRequests() { return apiRequests },
    get sentMessages() { return sentMessages },
    get closedEvents() { return closedEvents },
    get blockedRequestUrls() { return blockedRequestUrls },
  }
}

function settleSessionSetup(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

test('plugin panel uses an ephemeral plugin-specific WebContentsView and a token-scoped protocol', async () => {
  const fake = fakeController()
  const result = await fake.controller.open({ pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds })
  assert.deepEqual(result, { ok: true, value: { opened: true, openToken: 1 } })
  assert.equal(fake.sessionPartition, `${PLUGIN_PANEL_PARTITION_PREFIX}sample-plugin/1.0.0:1`)
  assert.deepEqual(fake.viewOptions?.webPreferences, {
    preload: '/app/plugin-ui-preload.js',
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webviewTag: false,
    webSecurity: true,
    partition: 'plugin-ui-sample-plugin/1.0.0:1',
    devTools: false,
  })
  assert.equal(fake.loadedUrl, `agent-pets://plugin/${token}/ui/index.html`)
  assert.equal(fake.controller.activePluginId(), 'sample-plugin')

  const decisions: Array<{ url: string; method: string; cancel: boolean }> = []
  fake.beforeRequest?.({ url: fake.loadedUrl, method: 'GET' }, decision => decisions.push({ url: fake.loadedUrl, method: 'GET', cancel: decision.cancel }))
  fake.beforeRequest?.({ url: 'https://example.com/', method: 'GET' }, decision => decisions.push({ url: 'https://example.com/', method: 'GET', cancel: decision.cancel }))
  fake.beforeRequest?.({ url: `agent-pets://plugin/${token}/ui/app.js`, method: 'POST' }, decision => decisions.push({ url: 'post', method: 'POST', cancel: decision.cancel }))
  assert.deepEqual(decisions.map(item => item.cancel), [false, true, true])
  assert.deepEqual(fake.blockedRequestUrls, [
    'https://example.com/',
    `agent-pets://plugin/${token}/ui/app.js`,
  ])

  const deniedPermissions: boolean[] = []
  fake.permissionRequest?.({}, 'media', allowed => deniedPermissions.push(allowed))
  assert.deepEqual(deniedPermissions, [false])
  assert.equal(fake.permissionCheck?.({}, 'media'), false)
  let downloadPrevented = false
  fake.willDownload?.({ preventDefault: () => { downloadPrevented = true } })
  assert.equal(downloadPrevented, true)
  assert.deepEqual(fake.openHandler?.(), { action: 'deny' })
  assert.deepEqual(fake.proxyConfigs, [await pluginNoEgressProxy()])
  assert.notEqual((await pluginNoEgressProxy()).proxyRules, 'http://127.0.0.1:1')
  assert.deepEqual(fake.webrtcPolicies, ['disable_non_proxied_udp'])

  for (const eventName of ['will-navigate', 'will-redirect', 'will-attach-webview']) {
    let blocked = false
    fake.listeners.get(eventName)?.({ preventDefault: () => { blocked = true } })
    assert.equal(blocked, true, eventName)
  }

  const contents = fake.addedView?.webContents
  const success = await fake.controller.handleApiRequest(contents, 'feed.notify', [{ title: 'ok' }])
  assert.deepEqual(success, { ok: true, value: { method: 'feed.notify' } })
  assert.deepEqual(
    await fake.controller.handleApiRequest(contents, 'links.openExternal', ['https://example.com/', true]),
    { ok: true, value: { method: 'links.openExternal' } },
  )
  assert.deepEqual(
    await fake.controller.handleApiRequest(contents, 'links.openExternal', ['https://example.com/']),
    { ok: false, error: 'invalid_request' },
  )
  assert.deepEqual(fake.controller.postMessage('sample-plugin', { type: 'from-worker' }), { ok: true, value: { delivered: true } })
  assert.deepEqual(fake.controller.postMessage('another-plugin', { type: 'private' }), { ok: true, value: { delivered: false } })
  assert.deepEqual(fake.sentMessages, [{ type: 'from-worker' }])
  const forbidden = await fake.controller.handleApiRequest(contents, 'secrets.get', ['secret'])
  assert.deepEqual(forbidden, { ok: false, error: 'not_permitted' })
  assert.deepEqual(
    await fake.controller.handleApiRequest(contents, 'ui.postMessage', ['x'.repeat(PLUGIN_PANEL_MESSAGE_MAX_BYTES + 1)]),
    { ok: false, error: 'too_large' },
  )
  assert.deepEqual(fake.apiRequests, [
    { pluginId: 'sample-plugin', method: 'feed.notify' },
    { pluginId: 'sample-plugin', method: 'links.openExternal' },
  ])
  assert.deepEqual(await fake.controller.handleApiRequest({}, 'storage.get', ['key']), { ok: false, error: 'not_permitted' })

  fake.controller.close()
  assert.deepEqual(fake.controller.postMessage('sample-plugin', { type: 'after-close' }), { ok: true, value: { delivered: false } })
  assert.equal(fake.destroyed, true)
  assert.equal(fake.removeCount, 1)
  assert.deepEqual(fake.revoked, [{ pluginId: 'sample-plugin', token }])
  assert.equal(fake.controller.activePluginId(), null)
  assert.deepEqual(fake.closedEvents, [{ pluginId: 'sample-plugin', openToken: 1, reason: 'closed' }])
})

test('cancelled panel loads tolerate Electron clearing the destroyed view webContents', async () => {
  let rejectLoad: (error: Error) => void = () => assert.fail('load was not started')
  const fake = fakeController({
    loadURL: () => new Promise<void>((_resolve, reject) => { rejectLoad = reject }),
  })
  const opening = fake.controller.open({ pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds })
  await settleSessionSetup()
  assert.equal(fake.views.length, 1)
  fake.controller.close()
  assert.equal(fake.destroyed, true)
  // Electron can clear this getter after the native view is destroyed, before loadURL rejects.
  Object.defineProperty(fake.views[0]!.view, 'webContents', { get: () => undefined })
  rejectLoad(new Error('ERR_ABORTED'))
  assert.deepEqual(await opening, { ok: false, error: 'disabled' })
  assert.equal(fake.controller.activePluginId(), null)
  assert.equal(fake.removeCount, 1)
  assert.equal(fake.closedEvents.length, 1)
})

test('closing or replacing a panel while its session isolation is still being applied creates no view', async () => {
  const closed = fakeController()
  const closing = closed.controller.open({ pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds })
  closed.controller.close()
  assert.deepEqual(await closing, { ok: false, error: 'disabled' })
  assert.equal(closed.views.length, 0)
  assert.equal(closed.controller.activePluginId(), null)

  const replaced = fakeController()
  const first = replaced.controller.open({ pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds })
  const second = replaced.controller.open({ pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 2, bounds: initialBounds })
  assert.deepEqual(await first, { ok: false, error: 'disabled' })
  assert.deepEqual(await second, { ok: true, value: { opened: true, openToken: 2 } })
  assert.equal(replaced.views.length, 1)
  replaced.controller.close()
})

const openOptions = { entry: 'ui/index.html', revision: '1.0.0:1', bounds: initialBounds }

test('every partition registers the protocol exactly once, however many opens race or follow', async () => {
  const fake = fakeController()
  const results = await Promise.all([1, 2, 3].map(openToken => fake.controller.open({ pluginId: 'sample-plugin', openToken, ...openOptions })))
  assert.deepEqual(results.map(result => result.ok), [false, false, true])
  assert.equal(fake.proxyConfigs.length, 1)
  assert.deepEqual(await fake.controller.open({ pluginId: 'sample-plugin', openToken: 4, ...openOptions }), { ok: true, value: { opened: true, openToken: 4 } })
  assert.equal(fake.proxyConfigs.length, 1)
})

test('a failed proxy setup may be retried because nothing was registered yet', async () => {
  const fake = fakeController({ failProxyOnce: true })
  assert.deepEqual(await fake.controller.open({ pluginId: 'sample-plugin', openToken: 1, ...openOptions }), { ok: false, error: 'disabled' })
  assert.equal(fake.views.length, 0)
  assert.deepEqual(await fake.controller.open({ pluginId: 'sample-plugin', openToken: 2, ...openOptions }), { ok: true, value: { opened: true, openToken: 2 } })
})

test('every installation gets its own browser storage, so nothing a page wrote reaches a version with other permissions', async () => {
  const fake = fakeController()
  const partitions: Array<string | undefined> = []
  for (const [index, revision] of ['1.0.0:1', '2.0.0:2', '1.0.0:3', '1.0.0:1'].entries()) {
    await fake.controller.open({ pluginId: 'sample-plugin', openToken: index + 1, ...openOptions, revision })
    partitions.push(fake.viewOptions?.webPreferences.partition)
  }
  assert.deepEqual(partitions, ['1.0.0:1', '2.0.0:2', '1.0.0:3', '1.0.0:1'].map(revision => `plugin-ui-sample-plugin/${revision}`))
  assert.equal(fake.sessions.size, 3)
  assert.deepEqual(fake.cleared, ['1.0.0:1', '2.0.0:2', '1.0.0:3'].map(revision => `plugin-ui-sample-plugin/${revision}`), 'only the current installation keeps its storage')
  assert.deepEqual(await fake.controller.open({ pluginId: 'sample-plugin', openToken: 9, ...openOptions, revision: '' }), { ok: false, error: 'invalid_request' })
})

test('a known method with bad arguments is an invalid request, not a missing permission', () => {
  assert.deepEqual(checkPanelApiCall('usage.list', [undefined]), { ok: false, error: 'invalid_request' })
  assert.deepEqual(checkPanelApiCall('usage.list', [{ from: Number.NaN }]), { ok: false, error: 'invalid_request' })
  assert.deepEqual(checkPanelApiCall('secrets.get', [undefined]), { ok: false, error: 'not_permitted' })
})

test('an open panel is closed when the plugin revision changes, even though the plugin stays allowed', async () => {
  const fake = fakeController()
  await fake.controller.open({ pluginId: 'sample-plugin', openToken: 1, ...openOptions })
  fake.controller.closeIfNotAllowed((_pluginId, revision) => revision === '1.0.0:1')
  assert.equal(fake.controller.activePluginId(), 'sample-plugin')
  fake.controller.closeIfNotAllowed((_pluginId, revision) => revision === '2.0.0:2')
  assert.equal(fake.controller.activePluginId(), null)
  assert.deepEqual(fake.closedEvents, [{ pluginId: 'sample-plugin', openToken: 1, reason: 'disabled' }])
})

test('plugin panel refuses to attach a view without valid frame bounds', async () => {
  const fake = fakeController()
  const result = await fake.controller.open({
    pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1,
    bounds: { x: 0, y: 0, width: 0, height: 1 },
  })
  assert.deepEqual(result, { ok: false, error: 'invalid_request' })
  assert.equal(fake.views.length, 0)
  assert.equal(fake.addedViews.length, 0)
})

test('stale close after a rapid close-open cannot close the newer panel', async () => {
  const { promise: firstLoad, resolve: finishFirstLoad } = Promise.withResolvers<void>()
  const fake = fakeController({ loadURL: (_url, viewIndex) => viewIndex === 0 ? firstLoad : Promise.resolve() })
  const firstOpen = fake.controller.open({ pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds })
  await settleSessionSetup()
  fake.controller.close('closed', 1)

  const secondResult = await fake.controller.open({ pluginId: 'another-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 2, bounds: initialBounds })
  assert.deepEqual(secondResult, { ok: true, value: { opened: true, openToken: 2 } })
  finishFirstLoad()
  assert.deepEqual(await firstOpen, { ok: false, error: 'disabled' })

  fake.controller.close('closed', 1)
  assert.equal(fake.controller.activePluginId(), 'another-plugin')
  assert.deepEqual(fake.closedEvents, [{ pluginId: 'sample-plugin', openToken: 1, reason: 'closed' }])
  fake.controller.close('closed', 2)
})

test('plugin panel remains hidden until the renderer acknowledges legal bounds', async () => {
  const fake = fakeController()
  const result = await fake.controller.open({
    pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds,
  })
  assert.deepEqual(result, { ok: true, value: { opened: true, openToken: 1 } })
  assert.deepEqual(fake.views[0]?.visibility, [false])

  assert.equal(fake.controller.setBounds(1, { ...initialBounds, width: 0 }), false)
  assert.deepEqual(fake.views[0]?.visibility, [false])

  assert.equal(fake.controller.setBounds(1, initialBounds), true)
  assert.deepEqual(fake.views[0]?.visibility, [false, true])
  fake.controller.close()
})

test('plugin panel relayouts from insets on window resize and only hides while too small', async () => {
  const fake = fakeController()
  await fake.controller.open({
    pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds,
  })
  const insets = { left: 10, top: 60, right: 10, bottom: 20 }
  assert.equal(fake.controller.setLayout(2, insets, { width: 720, height: 580 }), false)
  assert.equal(fake.controller.setLayout(1, insets, { width: 720, height: 580 }), true)
  assert.deepEqual(fake.views[0]?.bounds.at(-1), { x: 10, y: 60, width: 700, height: 500 })

  fake.controller.relayout({ width: 460, height: 420 })
  assert.deepEqual(fake.views[0]?.bounds.at(-1), { x: 10, y: 60, width: 440, height: 340 })

  fake.controller.relayout({ width: 15, height: 70 })
  assert.equal(fake.views[0]?.visibility.at(-1), false)
  assert.equal(fake.controller.activePluginId(), 'sample-plugin')
  assert.deepEqual(fake.closedEvents, [])

  fake.controller.relayout({ width: 460, height: 420 })
  assert.equal(fake.views[0]?.visibility.at(-1), true)
  fake.controller.close()
})

test('plugin panel closes after the renderer bounds acknowledgement times out', async () => {
  const fake = fakeController({ ackTimeoutMs: 5 })
  await fake.controller.open({
    pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds,
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.equal(fake.controller.activePluginId(), null)
  assert.equal(fake.views[0]?.visibility.includes(true), false)
  assert.equal(fake.views[0]?.destroyed, true)
  assert.deepEqual(fake.closedEvents, [{ pluginId: 'sample-plugin', openToken: 1, reason: 'renderer_unavailable' }])
})

test('plugin panel acknowledgement timeout starts after the renderer finishes loading', async () => {
  let finishLoading: (() => void) | undefined
  const fake = fakeController({
    ackTimeoutMs: 5,
    loadTimeoutMs: 1_000,
    loadURL: () => new Promise(resolve => { finishLoading = resolve }),
  })
  const opening = fake.controller.open({
    pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds,
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.equal(fake.controller.activePluginId(), 'sample-plugin')
  assert.deepEqual(fake.closedEvents, [])

  finishLoading?.()
  assert.deepEqual(await opening, { ok: true, value: { opened: true, openToken: 1 } })
  assert.equal(fake.controller.setBounds(1, initialBounds), true)
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.equal(fake.controller.activePluginId(), 'sample-plugin')
  assert.equal(fake.views[0]?.visibility.at(-1), true)
  assert.deepEqual(fake.closedEvents, [])
  fake.controller.close()
})

test('plugin panel closes when the renderer never finishes loading', async () => {
  let finishLoading: (() => void) | undefined
  const fake = fakeController({
    ackTimeoutMs: 1_000,
    loadTimeoutMs: 5,
    loadURL: () => new Promise(resolve => { finishLoading = resolve }),
  })
  const opening = fake.controller.open({
    pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds,
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.equal(fake.controller.activePluginId(), null)
  assert.equal(fake.views[0]?.visibility.includes(true), false)
  assert.equal(fake.views[0]?.destroyed, true)
  assert.deepEqual(fake.closedEvents, [{ pluginId: 'sample-plugin', openToken: 1, reason: 'renderer_unavailable' }])

  finishLoading?.()
  assert.deepEqual(await opening, { ok: false, error: 'disabled' })
})

test('plugin panel closes when the host window is hidden before acknowledging bounds', async () => {
  const fake = fakeController()
  await fake.controller.open({
    pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds,
  })
  fake.setParentVisible(false)
  fake.controller.onPanelWindowHidden()

  assert.equal(fake.controller.activePluginId(), null)
  assert.deepEqual(fake.closedEvents, [{ pluginId: 'sample-plugin', openToken: 1, reason: 'hidden' }])
})

test('plugin panel closes when its host renderer reloads', async () => {
  const fake = fakeController()
  await fake.controller.open({
    pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds,
  })
  fake.controller.onPanelRendererReload()

  assert.equal(fake.controller.activePluginId(), null)
  assert.deepEqual(fake.closedEvents, [{ pluginId: 'sample-plugin', openToken: 1, reason: 'renderer_unavailable' }])
})

test('plugin panel ignores bounds acknowledgements with a mismatched open token', async () => {
  const fake = fakeController()
  await fake.controller.open({
    pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds,
  })
  assert.equal(fake.controller.setBounds(2, initialBounds), false)
  assert.deepEqual(fake.views[0]?.visibility, [false])
  assert.equal(fake.controller.activePluginId(), 'sample-plugin')
  fake.controller.close()
})

test('plugin panel refuses to open while the host window is hidden', async () => {
  const fake = fakeController({ parentVisible: false })
  const result = await fake.controller.open({
    pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds,
  })
  assert.deepEqual(result, { ok: false, error: 'panel_unavailable' })
  assert.equal(fake.views.length, 0)
  assert.equal(fake.addedViews.length, 0)
})

test('plugin panel reports load failures and renderer crashes to the host', async () => {
  const loadFailure = fakeController({ loadURL: async () => { throw new Error('load failed') } })
  assert.deepEqual(
    await loadFailure.controller.open({ pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds }),
    { ok: false, error: 'panel_load_failed' },
  )
  assert.deepEqual(loadFailure.closedEvents, [{ pluginId: 'sample-plugin', openToken: 1, reason: 'load_failed' }])
  assert.equal(loadFailure.controller.activePluginId(), null)

  const crashed = fakeController()
  await crashed.controller.open({ pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds })
  crashed.views[0]?.listeners.get('render-process-gone')?.()
  assert.deepEqual(crashed.closedEvents, [{ pluginId: 'sample-plugin', openToken: 1, reason: 'renderer_crashed' }])
  assert.equal(crashed.controller.activePluginId(), null)

  const destroyed = fakeController()
  await destroyed.controller.open({ pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds })
  destroyed.views[0]?.listeners.get('destroyed')?.()
  assert.deepEqual(destroyed.closedEvents, [{ pluginId: 'sample-plugin', openToken: 1, reason: 'destroyed' }])
  assert.equal(destroyed.controller.activePluginId(), null)
})

test('plugin panel request policy rejects external, cross-token, non-GET, and traversal requests', () => {
  assert.equal(isPluginPanelResourceAllowed(`agent-pets://plugin/${token}/ui/index.html`, token), true)
  assert.equal(isPluginPanelResourceAllowed('agent-pets://plugin/_shared/tokens.css', token), true)
  assert.equal(isPluginPanelResourceAllowed('https://example.com/', token), false)
  assert.equal(isPluginPanelResourceAllowed('agent-pets://plugin/other-token/ui/index.html', token), false)
  assert.equal(isPluginPanelResourceAllowed(`agent-pets://plugin/${token}/ui/index.html`, token, 'POST'), false)
  assert.equal(isPluginPanelResourceAllowed(`agent-pets://plugin/${token}/%2e%2e/secret.html`, token), false)
  assert.equal(isPluginPanelResourceAllowed(`agent-pets://plugin/${token}/ui/index.html?redirect=1`, token), false)
})

test('plugin panel preload bridge exposes only the approved API subset and unwraps coded errors', async () => {
  const messages = new Set<(data: unknown) => void>()
  let activated = true
  const invocations: Array<{ method: string; args: unknown[] }> = []
  const api = createPluginPanelPublicApi({
    invoke: async (method, args) => {
      invocations.push({ method, args })
      if (method === 'feed.notify') return { ok: true, value: { itemId: 'item-1' } }
      if (method === 'links.openExternal' && args[1] === true) return { ok: true, value: { opened: true } }
      if (method === 'links.openExternal') return { ok: false, error: 'denied' }
      if (method === 'ui.postMessage' && args[0] && typeof args[0] === 'object'
        && 'type' in args[0] && args[0].type === 'limited') return { ok: false, error: 'rate_limited' }
      if (method === 'ui.postMessage') return { ok: true, value: { delivered: true } }
      return { ok: false, error: 'not_permitted' }
    },
    consumeUserActivation: () => {
      const value = activated
      activated = false
      return value
    },
    onMessage: listener => { messages.add(listener); return () => messages.delete(listener) },
  })
  assert.deepEqual(Object.keys(api).sort(), ['feed', 'links', 'locale', 'log', 'net', 'pet', 'ports', 'quota', 'settings', 'skills', 'storage', 'theme', 'turns', 'ui', 'usage'])
  assert.equal('secrets' in api, false)
  assert.equal('requestHost' in api.net, false)
  assert.deepEqual(await api.feed.notify({ title: 'test' }), { itemId: 'item-1' })
  assert.deepEqual(await api.links.openExternal('https://example.com/source'), { opened: true })
  assert.deepEqual(invocations.at(-1), {
    method: 'links.openExternal',
    args: ['https://example.com/source', true],
  })
  await assert.rejects(api.links.openExternal('https://example.com/source'), (error: unknown) => (
    error instanceof Error && 'code' in error && error.code === 'denied'
  ))
  assert.deepEqual(await api.ui.postMessage({ type: 'panel' }), { delivered: true })
  await assert.rejects(api.ui.postMessage({ type: 'limited' }), (error: unknown) => (
    error instanceof Error && 'code' in error && error.code === 'rate_limited'
  ))
  await assert.rejects(api.storage.get('key'), (error: unknown) => (
    error instanceof Error && 'code' in error && error.code === 'not_permitted'
  ))

  const received: unknown[] = []
  const dispose = api.ui.onMessage(value => received.push(value))
  for (const listener of messages) listener({ type: 'worker' })
  assert.deepEqual(received, [{ type: 'worker' }])
  dispose()
  assert.equal(messages.size, 0)
})


test('hiding the settings panel before acknowledgement closes the view with a silent hidden reason', async () => {
  const fake = fakeController()
  const result = await fake.controller.open({ pluginId: 'sample-plugin', entry: 'panel/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds })
  assert.equal(result.ok, true)
  fake.controller.onPanelWindowHidden()
  assert.deepEqual(fake.closedEvents, [{ pluginId: 'sample-plugin', openToken: 1, reason: 'hidden' }])
})

test('hiding the settings panel suspends an acknowledged view and restores it on relayout', async () => {
  const fake = fakeController()
  await fake.controller.open({ pluginId: 'sample-plugin', entry: 'panel/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds })
  const insets = { left: 8, top: 64, right: 8, bottom: 8 }
  assert.equal(fake.controller.setLayout(1, insets, { width: 496, height: 432 }), true)

  fake.setParentVisible(false)
  fake.controller.onPanelWindowHidden()
  assert.equal(fake.controller.activePluginId(), 'sample-plugin')
  assert.equal(fake.views[0]?.destroyed, false)
  assert.deepEqual(fake.revoked, [])
  assert.deepEqual(fake.closedEvents, [])
  assert.equal(fake.views[0]?.visibility.at(-1), false)

  fake.controller.relayout({ width: 496, height: 432 })
  assert.equal(fake.controller.activePluginId(), 'sample-plugin')
  assert.equal(fake.views[0]?.visibility.at(-1), false)

  fake.setParentVisible(true)
  fake.controller.relayout({ width: 520, height: 440 })
  assert.equal(fake.views[0]?.visibility.at(-1), true)
  assert.deepEqual(fake.views[0]?.bounds.at(-1), { x: 8, y: 64, width: 504, height: 368 })
  fake.controller.close()
})

test('theme changes reach only the open panel page, and theme.get is allowed for any sender that owns the view', async () => {
  const fake = fakeController()
  const snapshot = themeSnapshot()
  fake.controller.notifyThemeChanged(snapshot)
  assert.deepEqual(fake.sentMessages, [], 'no page open: nothing is sent')
  await fake.controller.open({ pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds })
  const contents = fake.addedView?.webContents
  assert.deepEqual(await fake.controller.handleApiRequest(contents, 'theme.get', []), { ok: true, value: { method: 'theme.get' } })
  assert.deepEqual(await fake.controller.handleApiRequest({}, 'theme.get', []), { ok: false, error: 'not_permitted' })
  fake.controller.notifyThemeChanged(snapshot)
  assert.deepEqual(fake.sentMessages, [snapshot])
  fake.controller.close('closed')
  fake.controller.notifyThemeChanged(snapshot)
  assert.equal(fake.sentMessages.length, 1)
})

test('data and locale changes reach only the open page of the right plugin', async () => {
  const fake = fakeController()
  fake.controller.notifyDataChanged('sample-plugin', 'usage')
  fake.controller.notifyLocaleChanged('en-US')
  assert.deepEqual(fake.sentMessages, [], 'no page open')
  await fake.controller.open({ pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds })
  fake.controller.notifyDataChanged('other-plugin', 'usage')
  assert.deepEqual(fake.sentMessages, [], 'another plugin')
  fake.controller.notifyDataChanged('sample-plugin', 'usage')
  fake.controller.notifyLocaleChanged('en-US')
  assert.deepEqual(fake.sentMessages, ['usage', 'en-US'])
})

test('the initial theme snapshot is returned only to the open panel page', async () => {
  const fake = fakeController()
  assert.equal(fake.controller.initialTheme({}), null, 'no page open')
  await fake.controller.open({ pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds })
  const contents = fake.addedView?.webContents
  assert.deepEqual(fake.controller.initialTheme(contents), themeSnapshot())
  assert.equal(fake.controller.initialTheme({}), null, 'another sender')
  fake.controller.close('closed')
  assert.equal(fake.controller.initialTheme(contents), null, 'after close')
})

test('panel ports calls are allow-listed with fixed argument shapes', async () => {
  const fake = fakeController()
  await fake.controller.open({ pluginId: 'sample-plugin', entry: 'ui/index.html', revision: '1.0.0:1', openToken: 1, bounds: initialBounds })
  const contents = fake.addedView?.webContents
  assert.deepEqual(await fake.controller.handleApiRequest(contents, 'ports.list', []), { ok: true, value: { method: 'ports.list' } })
  assert.deepEqual(await fake.controller.handleApiRequest(contents, 'ports.list', ['plugin-b']), { ok: false, error: 'invalid_request' })
  assert.deepEqual(await fake.controller.handleApiRequest(contents, 'ports.openInBrowser', ['token']), { ok: false, error: 'invalid_request' })
  assert.deepEqual(await fake.controller.handleApiRequest(contents, 'ports.openInBrowser', ['token', true, 'x']), { ok: false, error: 'invalid_request' })
  assert.deepEqual(await fake.controller.handleApiRequest(contents, 'ports.openInBrowser', ['token', true]), { ok: true, value: { method: 'ports.openInBrowser' } })
  assert.deepEqual(await fake.controller.handleApiRequest(contents, 'ports.terminate', ['token']), { ok: false, error: 'invalid_request' })
  assert.deepEqual(await fake.controller.handleApiRequest(contents, 'ports.terminate', ['token', true]), { ok: true, value: { method: 'ports.terminate' } })
  assert.deepEqual(await fake.controller.handleApiRequest(contents, 'ports.kill', ['token', true]), { ok: false, error: 'not_permitted' })
  fake.controller.close()
})

test('panel bridge sends ports.list without arguments and appends the one-shot activation to openInBrowser', async () => {
  let activated = true
  const invocations: Array<{ method: string; args: unknown[] }> = []
  const api = createPluginPanelPublicApi({
    invoke: async (method, args) => {
      invocations.push({ method, args })
      if (method === 'ports.list') return { ok: true, value: { entries: [] } }
      return args[1] === true ? { ok: true, value: { opened: true } } : { ok: false, error: 'denied' }
    },
    consumeUserActivation: () => {
      const value = activated
      activated = false
      return value
    },
    onMessage: () => () => {},
  })
  assert.deepEqual(await api.ports.list(), { entries: [] })
  assert.deepEqual(invocations.at(-1), { method: 'ports.list', args: [] })
  assert.deepEqual(await api.ports.openInBrowser('token'), { opened: true })
  assert.deepEqual(invocations.at(-1), { method: 'ports.openInBrowser', args: ['token', true] })
  await assert.rejects(api.ports.openInBrowser('token'), (error: unknown) => error instanceof Error && 'code' in error && error.code === 'denied')
  assert.deepEqual(invocations.at(-1), { method: 'ports.openInBrowser', args: ['token', false] })
  assert.equal(Object.isFrozen(api.ports), true)
  assert.deepEqual(Object.keys(api.ports).sort(), ['list', 'openInBrowser', 'terminate'])
  assert.deepEqual(await api.ports.terminate('token').catch((error: { code: string }) => error.code), 'denied')
  assert.deepEqual(invocations.at(-1), { method: 'ports.terminate', args: ['token', false] })
})
