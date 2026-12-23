import { egressSourcesOf, hostDataNames } from '#shared/utils/plugin-host-data.ts'
import { grantedPermissionUnits } from '#shared/utils/plugin-permission-units.ts'
import type { PluginDataRead, PluginDataTopic } from '#shared/types/plugin-data.ts'
import { e2eFixtures } from '../e2e-fixtures.ts'
import { randomUUID } from 'node:crypto'
import type { App, BrowserWindow, MessageBoxOptions, MessageBoxReturnValue, NativeTheme, SafeStorage, Session, Shell, WebContentsView } from 'electron'
import type { TranslationKey, TranslationParams } from '#shared/i18n.ts'
import type { AppLocale } from '#shared/types/locale.ts'
import type { PanelThemeState, PetThemeState } from '#shared/types/panel-theme.ts'
import type { PluginBadgeView, PluginEventSourceStatusView, PluginFeedItem, PluginPanelViewClosedEvent } from '#shared/types/plugin.ts'
import { recordOrEmpty } from '#shared/utils/value-guards.ts'
import type { LogLevel } from '../diagnostics/logger.ts'
import { PluginAgentStatusController } from '../plugin-agent-status.ts'
import { PluginBadgeController } from '../plugin-badges.ts'
import { PluginBroker, type PluginBrokerOptions } from '../plugin-broker.ts'
import { PluginCommandController } from '../plugin-commands.ts'
import { PluginDeveloperModeWatcher } from '../plugin-developer-mode.ts'
import { PluginEventSourceController } from '../plugin-event-source.ts'
import { PluginExternalLinkController } from '../plugin-external-links.ts'
import { PluginFeedController } from '../plugin-feed.ts'
import { PluginHostGrantController, sanitizePluginHostRequestReason } from '../plugin-host-grants.ts'
import type { PluginHostWindowController } from '../plugin-host-window.ts'
import type { TerminateConfirmRequest } from '../plugin-local-ports-terminate.ts'
import { PluginLocalPortsController } from '../plugin-local-ports.ts'
import { filterPluginRequestHeaders, isPublicPluginNetworkHost, PluginNetworkClient, stripPluginSetCookieHeaders, type PluginNetDependencies } from '../plugin-net.ts'
import { PluginPanelViewController, type PluginPanelNativeView, type PluginPanelViewSession } from '../plugin-panel-view.ts'
import { isPanelOnlyMethod, type PluginPanelOnlyMethod } from '../plugin-panel-view-bridge.ts'
import { pluginHostMemoryBudgetMb, PluginPreferencesStore } from '../plugin-preferences.ts'
import { PluginRegistry } from '../plugin-registry.ts'
import { PluginSecretConsentStore } from '../plugin-secret-consent.ts'
import { PluginSecretsStore } from '../plugin-secrets.ts'
import { PluginSettingsStore } from '../plugin-settings.ts'
import { PluginUiMessageGuard } from '../plugin-ui-messages.ts'
import type { ProcessControl } from '../port-inventory-process-control.ts'
import type { PortInventory } from '../port-inventory.ts'
import type { PresentationController } from '../presentation-controller.ts'
import { denySessionPermissions } from '../plugin-isolation.ts'
import { readRegularFileWithin } from '../regular-file.ts'
import { PanelThemeRuntime } from './panel-theme-runtime.ts'
import type { PluginContext, PluginContexts } from './plugin-contexts.ts'
import { liveWindow, type WindowPair } from './window-pair.ts'

/** Electron 的型別沒有公開 `webContents.destroy`，這裡補上控制器需要的成員。 */
type PanelNativeView = WebContentsView & PluginPanelNativeView
type RequestHost = NonNullable<PluginBrokerOptions['onRequestHost']>

/** 插件服務用到的控制器；一次全部建好、一次全部釋放，所以其他地方只需判斷整組在不在。 */
export interface PluginSuite {
  registry: PluginRegistry
  preferences: PluginPreferencesStore
  secrets: PluginSecretsStore
  secretConsent: PluginSecretConsentStore
  settings: PluginSettingsStore
  hostGrants: PluginHostGrantController
  developerWatcher: PluginDeveloperModeWatcher
  badges: PluginBadgeController
  agentStatus: PluginAgentStatusController
  eventSource: PluginEventSourceController
  network: PluginNetworkClient
  themes: PanelThemeRuntime
  feed: PluginFeedController
  broker: PluginBroker
  host: PluginHostWindowController
  commands: PluginCommandController
  panelView: PluginPanelViewController<PanelNativeView>
  externalLinks: PluginExternalLinkController
  localPorts: PluginLocalPortsController
  messageGuard: PluginUiMessageGuard
  /** 只送主題名，而且只送給有權限的插件；資料由插件自己再讀。 */
  announceData(topic: PluginDataTopic): void
  announceLocale(locale: AppLocale): void
}

export interface PluginSuiteDeps {
  userDataDirectory: string
  uiPreloadPath: string
  tokensCss: string
  electron: {
    session: { fromPartition(partition: string): Session }
    safeStorage: SafeStorage
    nativeTheme: Pick<NativeTheme, 'shouldUseDarkColors'>
    shell: Pick<Shell, 'openExternal'>
    app: Pick<App, 'getAppMetrics'>
  }
  windows: WindowPair
  contexts: PluginContexts
  /** 整組釋放後是 null；控制器互相呼叫一律經過它，晚到的回呼就不會碰到已釋放的物件。 */
  live(): PluginSuite | null
  showDialog(parent: BrowserWindow | null, options: MessageBoxOptions): Promise<MessageBoxReturnValue>
  createWebContentsView(options: ConstructorParameters<typeof WebContentsView>[0]): WebContentsView
  createHostWindow(options: ConstructorParameters<typeof PluginHostWindowController>[0]): PluginHostWindowController
  requestNetwork(networkSession: Session, url: string, init: RequestInit): Promise<Response>
  /** 省略時查系統 DNS。 */
  lookupAll?: PluginNetDependencies['lookupAll']
  ports: { inventory: PortInventory; processControl: ProcessControl }
  translate(key: TranslationKey, params?: TranslationParams): string
  locale: { readonly value: AppLocale }
  log(level: LogLevel, channel: string, message: string, detail?: unknown): void
  /** 插件讀取宿主資料；權限與次數已由 broker 檢查，`query` 尚未驗證。 */
  readData(kind: PluginDataRead, query: unknown): Promise<unknown> | unknown
  ownPorts(): number[]
  dndEnabled(): boolean
  isFeedVisible(): boolean
  rendererOrigin(): string | null
  submitReaction(pluginId: string, input: unknown): ReturnType<PresentationController['submitPluginReaction']> | null
  /** 偏好、授權或安裝狀態改變之後重新套用。 */
  sync(): Promise<void>
  disableCrashed(pluginId: string): boolean
  send: {
    badges(badges: PluginBadgeView[]): void
    feedItem(item: PluginFeedItem): void
    unreadCount(count: number): void
    eventSources(statuses: PluginEventSourceStatusView[]): void
    panelTheme(state: PanelThemeState): void
    petTheme(state: PetThemeState): void
    panelViewClosed(event: PluginPanelViewClosedEvent): void
  }
}

function createNetworkSession(deps: PluginSuiteDeps): Session {
  const session = deps.electron.session.fromPartition('plugin-network')
  denySessionPermissions(session)
  session.webRequest.onBeforeSendHeaders((details, callback) => {
    callback({ requestHeaders: filterPluginRequestHeaders(details.requestHeaders) })
  })
  session.webRequest.onHeadersReceived((details, callback) => {
    callback({ responseHeaders: stripPluginSetCookieHeaders(details.responseHeaders) })
  })
  return session
}

/** 插件自己的檔案以一次性 token 定址；宿主與面板共用同一份，才不會讀到對方以外的目錄。 */
function createRootTokens(contexts: PluginContexts) {
  const roots = new Map<string, string>()
  return {
    /** 面板說得出是哪一次安裝；等待期間已經換成別的安裝就不給。 */
    create(pluginId: string, revision?: string): string {
      const root = contexts.root(pluginId)
      if (!root || (revision !== undefined && revision !== contexts.revision(pluginId))) throw new Error('Plugin is unavailable')
      const token = randomUUID()
      roots.set(token, root)
      return token
    },
    revoke: (_pluginId: string, token: string) => { roots.delete(token) },
    root: (token: string) => roots.get(token) ?? null,
  }
}

// 面板與寵物都在最上層，沒有父視窗的對話框會被它們蓋住。
function askUser(deps: PluginSuiteDeps, options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
  return deps.showDialog(liveWindow(deps.windows.panel()) ?? liveWindow(deps.windows.pet()), options)
}

function createHostRequest(deps: PluginSuiteDeps): RequestHost {
  return async (pluginId, rawHost, rawReason) => {
    const suite = deps.live()
    const context = deps.contexts.get(pluginId)
    if (!context?.manifest.permissions.network?.userGranted) return { ok: false, error: 'not_permitted' }
    const reason = sanitizePluginHostRequestReason(rawReason)
    if (!reason || !suite) return { ok: false, error: 'invalid_request' }
    const { hostGrants, preferences } = suite
    const installation = deps.contexts.revision(pluginId)
    if (!installation) return { ok: false, error: 'disabled' }
    const decision = hostGrants.begin(pluginId, rawHost, reason, context.grantedHosts)
    if (!decision.ok) return decision
    if (decision.alreadyGranted) return { granted: true, host: decision.host }
    if (!await isPublicPluginNetworkHost(decision.host, deps.lookupAll)) {
      decision.finish(true)
      return { ok: false, error: 'host_not_allowed' }
    }
    try {
      const name = context.manifest.name[deps.locale.value]
      const readable = egressSourcesOf(grantedPermissionUnits(context.manifest), true)
      const { response } = await askUser(deps, {
        type: 'question',
        title: deps.translate('pluginNetworkRequestTitle'),
        message: deps.translate('pluginNetworkRequestMessage', { name, host: decision.host, reason }),
        ...(readable.length > 0
          ? { detail: deps.translate('pluginNetworkRequestData', { data: hostDataNames(readable, deps.translate, deps.locale.value) }) }
          : {}),
        buttons: [deps.translate('pluginNetworkAllow'), deps.translate('pluginNetworkDeny')],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      })
      // 答覆只屬於提出請求的那次安裝；等待期間被移除、更新或重裝都作廢，否則會算到下一次安裝。
      if (deps.contexts.revision(pluginId) !== installation) {
        decision.finish(true)
        return { ok: false, error: 'disabled' }
      }
      if (response !== 0) {
        decision.finish(false)
        return { ok: false, error: 'denied' }
      }
      const { grantedHosts } = preferences.getPlugin(pluginId)
      preferences.updatePlugin(pluginId, { grantedHosts: [...new Set([...grantedHosts, decision.host])] })
      decision.finish(true)
      await deps.sync()
      return { granted: true, host: decision.host }
    } catch {
      decision.finish(true)
      return { ok: false, error: 'disabled' }
    }
  }
}

function createCrashHandler(deps: PluginSuiteDeps) {
  return (pluginId: string, consecutiveCrashes: number, reason: string): void => {
    deps.log('warn', 'plugin-host', `plugin crash reason=${reason} consecutive=${consecutiveCrashes}`, { pluginId })
    const suite = deps.live()
    suite?.badges.clearPlugin(pluginId)
    suite?.eventSource.clearPlugin(pluginId)
    if (!suite || consecutiveCrashes < 3) return
    const name = deps.contexts.get(pluginId)?.manifest.name ?? { 'zh-TW': pluginId, 'en-US': pluginId }
    const params = { name: name[deps.locale.value] }
    const hostGone = reason === 'host'
    if (hostGone) suite.broker.recordHostUnavailable(pluginId)
    suite.feed.addSystemNotification(
      pluginId,
      name,
      deps.translate(hostGone ? 'pluginHostUnavailableTitle' : 'pluginCrashDisabledTitle'),
      deps.translate(hostGone ? 'pluginHostUnavailableBody' : 'pluginCrashDisabledBody', params),
    )
    if (!deps.disableCrashed(pluginId)) deps.log('warn', 'plugin-host', 'plugin crash state could not be saved', { pluginId })
  }
}

export function createPluginSuite(deps: PluginSuiteDeps): PluginSuite {
  const { contexts, live, windows, userDataDirectory } = deps
  const { session, safeStorage, nativeTheme, shell, app } = deps.electron
  const t = deps.translate
  const tokens = createRootTokens(contexts)
  const messageGuard = new PluginUiMessageGuard()
  const disabled = { ok: false as const, error: 'disabled' as const }
  const openExternal = (url: string) => shell.openExternal(url)

  async function confirmPortTerminate(request: TerminateConfirmRequest): Promise<boolean> {
    const force = request.stage === 'force'
    const { response } = await askUser(deps, {
      type: 'warning',
      title: t('pluginPortsTerminateTitle'),
      message: t(force ? 'pluginPortsForceMessage' : 'pluginPortsTerminateMessage', {
        name: contexts.get(request.pluginId)?.manifest.name[deps.locale.value] ?? request.pluginId,
        port: request.port,
        process: request.processName,
        pid: request.pid,
        path: request.executablePath ?? t('pluginPortsPathUnknown'),
      }),
      buttons: [t('cancel'), t(force ? 'pluginPortsForceConfirm' : 'pluginPortsTerminateConfirm')],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    return response === 1
  }

  const registry = new PluginRegistry(userDataDirectory)
  const developerWatcher = new PluginDeveloperModeWatcher(500, pluginId => {
    live()?.broker.recordSystemDiagnostic(pluginId, 'invalid_request', 'developer.reload')
  })
  const preferences = new PluginPreferencesStore(userDataDirectory)
  const secrets = new PluginSecretsStore(userDataDirectory, safeStorage)
  const secretConsent = new PluginSecretConsentStore(userDataDirectory)
  const settings = new PluginSettingsStore(userDataDirectory)

  /** 各控制器只看自己需要的欄位；沒有這個插件時一律是 null。 */
  function contextOf<T>(extra: (context: PluginContext) => T) {
    return (pluginId: string) => {
      const context = contexts.get(pluginId)
      return context ? { enabled: context.enabled, pluginsEnabled: context.pluginsEnabled, ...extra(context) } : null
    }
  }

  const badges = new PluginBadgeController({
    getContext: contextOf(context => ({
      contributesBadge: context.manifest.contributes.badge === true,
      pluginName: context.manifest.name,
      targetPetId: context.targetPetId,
    })),
    onChanged: deps.send.badges,
  })

  const agentStatus = new PluginAgentStatusController({
    emit: change => {
      for (const [pluginId, context] of contexts.all()) {
        if (context.enabled && context.pluginsEnabled && context.manifest.permissions.agentStatus) {
          live()?.host.notifyStatusChanged(pluginId, [change])
        }
      }
    },
  })

  const eventSourceContext = contextOf(context => ({
    pluginName: context.manifest.name,
    contribution: context.manifest.contributes.eventSource,
  }))
  const eventSource = new PluginEventSourceController({
    getContext: pluginId => {
      const context = eventSourceContext(pluginId)
      if (!context?.contribution) return null
      const { contribution, ...rest } = context
      return { ...rest, family: contribution.family, displayName: contribution.displayName }
    },
    onChanged: deps.send.eventSources,
  })

  const themes = new PanelThemeRuntime({
    userDataDirectory,
    readRegularFileWithin,
    send: deps.send.panelTheme,
    rendererOrigin: deps.rendererOrigin,
    sendPetStatus: deps.send.petTheme,
    sendPluginTheme: snapshot => {
      live()?.host.notifyThemeChanged(snapshot)
      live()?.panelView.notifyThemeChanged(snapshot)
    },
    initialMode: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
  })

  const feed = new PluginFeedController({
    emit: item => {
      const panelViewAvailable = Boolean(contexts.get(item.pluginId)?.manifest.contributes.panelView)
      deps.send.feedItem({ ...item, ...(panelViewAvailable ? { panelViewAvailable: true } : {}) })
    },
    onNotificationsChanged: deps.send.unreadCount,
    isPetVisible: deps.isFeedVisible,
    getGlobalState: () => ({
      pluginsEnabled: contexts.preferences()?.pluginsEnabled === true,
      dndEnabled: deps.dndEnabled(),
      rateLimitPer10Min: contexts.preferences()?.resources.globalFeedPer10Min,
    }),
    getPluginState: pluginId => {
      const context = contexts.get(pluginId)
      return context ? {
        enabled: context.enabled,
        muted: context.muted,
        targetPetId: context.targetPetId,
        rateLimitPer10Min: context.rateLimitPer10Min,
        name: context.manifest.name,
      } : null
    },
    isLinkHostAllowed: contexts.isLinkHostAllowed,
    resolveIconUrl: (pluginId, relativePath) => (contexts.get(pluginId) ? `agent-pets://plugin/${pluginId}/${relativePath}` : null),
  })

  const networkSession = createNetworkSession(deps)
  const network = new PluginNetworkClient({ lookupAll: deps.lookupAll, request: (url, init) => deps.requestNetwork(networkSession, url, init) })

  const broker = new PluginBroker({
    userDataDirectory,
    onLog: (pluginId, entry) => deps.log(entry.level === 'info' ? 'info' : entry.level === 'warn' ? 'warn' : 'error', `plugin:${pluginId}`, String(entry.message).slice(0, 300)),
    getContext: contexts.get,
    feed,
    network,
    onRequestHost: createHostRequest(deps),
    onSecretGet: (pluginId, key) => {
      const context = contexts.get(pluginId)
      if (!context || !live()) return disabled
      try {
        return secrets.get(pluginId, key, context.manifest.permissions.secrets ?? [])
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : null
        return { ok: false, error: code === 'secret_unavailable' || code === 'secret_not_found' || code === 'not_permitted'
          ? code : 'secret_unavailable' }
      }
    },
    onSettingsGet: pluginId => {
      const context = contexts.get(pluginId)
      if (!context || !live()) return disabled
      try { return settings.get(pluginId, context.manifest) } catch {
        return { ok: false, error: 'settings_invalid' }
      }
    },
    onAgentStatusGet: pluginId => {
      if (!contexts.get(pluginId)?.manifest.permissions.agentStatus) return { ok: false, error: 'not_permitted' }
      return live()?.agentStatus.getStatus() ?? { ok: false, error: 'agent_status_unavailable' }
    },
    onAgentEmit: (pluginId, event) => live()?.eventSource.emit(pluginId, event) ?? disabled,
    onThemeGet: () => themes.getPluginTheme(),
    onLocaleGet: () => deps.locale.value,
    onDataRead: deps.readData,
    onPortsList: async pluginId => {
      const result = await live()?.localPorts.list(pluginId)
      return result?.ok ? result.value : { ok: false, error: result?.error ?? 'disabled' }
    },
    onBadgeSet: (pluginId, badge) => {
      const result = badges.set(pluginId, badge)
      return result.ok ? result.value : { ok: false, error: result.error }
    },
    onReaction: (pluginId, request) => {
      const result = deps.submitReaction(pluginId, request)
      if (result?.accepted) return { ok: true }
      const error = result?.error
      return {
        ok: false,
        error: error === 'invalid_request' || error === 'queue_full' || error === 'rate_limited'
          || error === 'not_found' ? error : 'disabled',
      }
    },
  })

  const host = deps.createHostWindow({
    onRpc: (pluginId, request) => {
      const data = recordOrEmpty(request)
      if (data.method === 'ui.postMessage') {
        if (!Array.isArray(data.args) || data.args.length !== 1) return { ok: false, error: 'invalid_request' }
        if (typeof data.id !== 'string') return { ok: false, error: 'invalid_request' }
        const response = live()?.panelView.postMessage(pluginId, data.args[0]) ?? { ok: true as const, value: { delivered: false } }
        return { id: data.id, ...response }
      }
      return live()?.broker.handle(pluginId, request) ?? disabled
    },
    createPluginToken: tokens.create,
    revokePluginToken: tokens.revoke,
    pluginRootForToken: tokens.root,
    messageGuard,
    onPluginCrash: createCrashHandler(deps),
    onPluginReset: pluginId => live()?.eventSource.clearPlugin(pluginId),
    getMemoryBudgetMb: activePluginCount => pluginHostMemoryBudgetMb(contexts.preferences()?.resources.memoryMbPerPlugin ?? 0, activePluginCount),
  })

  const commands = new PluginCommandController({
    getContext: contextOf(context => ({ commandIds: (context.manifest.contributes.commands ?? []).map(command => command.id) })),
    dispatch: (pluginId, commandId) => live()?.host.invokeCommand(pluginId, commandId) ?? false,
  })

  const panelView = new PluginPanelViewController<PanelNativeView>({
    preloadPath: deps.uiPreloadPath,
    tokensCss: deps.tokensCss,
    getThemeSnapshot: () => themes.getPluginTheme(),
    getParentWindow: () => {
      const parent = liveWindow(windows.panel())
      if (!parent) return null
      return {
        isDestroyed: () => parent.isDestroyed(),
        isVisible: () => parent.isVisible(),
        addChildView: (view: PanelNativeView) => parent.contentView.addChildView(view),
        removeChildView: (view: PanelNativeView) => parent.contentView.removeChildView(view),
      }
    },
    // Electron's concrete Session satisfies the narrower controller seam; keep the seam independently mockable in tests.
    createSession: partition => session.fromPartition(partition) as PluginPanelViewSession,
    createView: options => {
      const view = deps.createWebContentsView(options)
      // 原生 view 不受網頁 overflow 裁切；底色透明，插件才能自己畫出與外框一致的圓角。
      view.setBackgroundColor('#00000000')
      return view as PanelNativeView
    },
    createToken: tokens.create,
    revokeToken: tokens.revoke,
    pluginRootForToken: tokens.root,
    messageGuard,
    onApiRequest: (pluginId, request) => {
      const suite = live()
      if (!suite) return disabled
      const { id, method, args } = request
      return isPanelOnlyMethod(method) ? panelOnly[method](suite, pluginId, args, id) : suite.broker.handle(pluginId, request)
    },
    onClosed: deps.send.panelViewClosed,
    onBlockedRequest: () => {
      const e2e = e2eFixtures<{ panelViewBlockedRequests: number }>()
      if (e2e) e2e.panelViewBlockedRequests = (e2e.panelViewBlockedRequests ?? 0) + 1
    },
  })

  const panelOnly: Record<PluginPanelOnlyMethod, (suite: PluginSuite, pluginId: string, args: unknown[], id: string) => unknown> = {
    'ui.postMessage': (suite, pluginId, args, id) => ({ id, ...suite.host.postUiMessageToWorker(pluginId, args[0]) }),
    'links.openExternal': (suite, pluginId, args) => suite.externalLinks.open(pluginId, args[0], args[1]),
    'ports.openInBrowser': (suite, pluginId, args) => suite.localPorts.openInBrowser(pluginId, args[0], args[1]),
    'ports.terminate': (suite, pluginId, args) => suite.localPorts.terminate(pluginId, args[0], args[1]),
  }

  const externalLinks = new PluginExternalLinkController({
    getContext: contextOf(context => ({ hosts: context.manifest.permissions.links?.hosts ?? [] })),
    openExternal,
  })

  const localPorts = new PluginLocalPortsController({
    getContext: contextOf(context => {
      const grants = context.manifest.permissions.localPorts
      return {
        list: grants?.list === true,
        openInBrowser: grants?.openInBrowser === true,
        terminate: grants?.terminate === true,
      }
    }),
    inventory: deps.ports.inventory,
    ownPids: () => [process.pid, process.ppid, ...app.getAppMetrics().map(metric => metric.pid)],
    ownPorts: deps.ownPorts,
    terminate: {
      processControl: deps.ports.processControl,
      confirm: confirmPortTerminate,
      audit: record => deps.log('info', 'plugin-ports', `terminate plugin=${record.pluginId} port=${record.port ?? '-'} process=${record.processName ?? '-'} result=${record.result}`),
    },
    openExternal,
  })

  return {
    registry, preferences, secrets, secretConsent, settings, hostGrants: new PluginHostGrantController(), developerWatcher,
    badges, agentStatus, eventSource, network, themes, feed, broker, host, commands, panelView, externalLinks, localPorts, messageGuard,
    announceData: topic => {
      for (const [pluginId, context] of contexts.all()) {
        if (!context.enabled || !context.pluginsEnabled || !context.manifest.permissions[topic]) continue
        host.notifyDataChanged(pluginId, topic)
        panelView.notifyDataChanged(pluginId, topic)
      }
    },
    announceLocale: locale => {
      host.notifyLocaleChanged(locale)
      panelView.notifyLocaleChanged(locale)
    },
  }
}

/** 順序有意義：先收掉畫面與會產生新工作的來源，最後才關宿主。 */
export function disposePluginSuite(suite: Pick<PluginSuite, 'panelView' | 'developerWatcher' | 'broker' | 'agentStatus' | 'host' | 'eventSource'>, clearContexts: () => void): void {
  suite.panelView.close()
  suite.developerWatcher.destroy()
  suite.broker.destroy()
  suite.agentStatus.destroy()
  clearContexts()
  suite.host.close()
  suite.eventSource.destroy()
}
