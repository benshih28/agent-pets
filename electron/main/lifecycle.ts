import type { PowerMonitor, Protocol, Screen } from 'electron'
import { ensurePermissionToken, ensurePresentationToken } from '../integrations/tokens.ts'
import type { MainServices } from './services.ts'

export interface NamedStep {
  name: string
  run(): void | Promise<void>
  /** 失敗時整個程式無法使用，不能只記錄後繼續。 */
  critical?: true
}

export interface StartupHooks {
  electron: { protocol: Pick<Protocol, 'handle'>; powerMonitor: Pick<PowerMonitor, 'on'>; screen: Pick<Screen, 'on'> }
  /** 部署整合腳本，回傳事件伺服器用的 token。 */
  refreshIntegrations(): string
  registerIpc(): void
  afterServices(): void
}

/** 啟動步驟。每一步各自容錯，失敗只影響自己；順序是契約（診斷檔也用這些名稱）。 */
export function startupSteps(services: MainServices, hooks: StartupHooks): NamedStep[] {
  const { windows, visibility, preferences, permission, plugins, desktopShell } = services
  const { protocol, powerMonitor, screen } = hooks.electron
  const tokens = { event: '', permission: '', presentation: '' }

  return [
    { name: 'integration-scripts', run: () => { tokens.event = hooks.refreshIntegrations() } },
    { name: 'project-routing', run: services.projectRouting.start },
    { name: 'tokens', run: () => {
      tokens.permission = ensurePermissionToken()
      tokens.presentation = ensurePresentationToken()
    } },
    { name: 'protocol', run: () => protocol.handle('agent-pets', services.handleProtocol) },
    { name: 'windows-fullscreen', run: visibility.startFullscreenDetector },
    { name: 'desktop', run: () => {
      preferences.start()
      permission.applyClaudeRespond(preferences.current())
      desktopShell.startNotifications()
      preferences.scheduleDndExpiry()
      desktopShell.startTray()
    } },
    // 視窗一載入就會呼叫 IPC，所以在建立寵物視窗前註冊；服務還沒好的請求會等到全部啟動完。
    { name: 'ipc', run: hooks.registerIpc, critical: true },
    // The pet becomes visible before plugins, history or achievements so a slow disk never delays the first paint.
    { name: 'pet-window', run: windows.createPet },
    { name: 'plugins', run: plugins.start },
    { name: 'fullscreen-targets', run: () => {
      visibility.syncTargets()
      visibility.refreshFullscreenDetector()
    } },
    { name: 'power-monitor', run: () => {
      powerMonitor.on('resume', () => plugins.suite()?.host.handleSystemResume())
      powerMonitor.on('on-battery', services.broadcastPowerSave)
      powerMonitor.on('on-ac', services.broadcastPowerSave)
      services.broadcastPowerSave()
    } },
    { name: 'presentation', run: () => services.presentation.start(tokens.presentation) },
    { name: 'plugin-host', run: async () => {
      await plugins.sync()
      services.pluginCatalog.initializeAutoCheck()
      services.appUpdate.initializeAutoCheck()
    } },
    { name: 'display-events', run: () => {
      screen.on('display-added', services.placement.rehomeForDisplayChange)
      screen.on('display-removed', services.placement.rehomeForDisplayChange)
      screen.on('display-metrics-changed', services.placement.rehomeForDisplayChange)
    } },
    { name: 'permission', run: () => permission.start(tokens.permission) },
    { name: 'progression', run: services.growth.startProgression },
    { name: 'achievements', run: services.growth.startAchievements },
    { name: 'history', run: services.history.start },
    { name: 'event-server', run: () => services.events.start(tokens.event) },
    { name: 'services-ready', run: hooks.afterServices },
    // 最後才建立，第二個渲染端就不會和寵物搶首次繪製；需要時 `windows.ensure()` 會先建，其他服務都容許它是 null。
    { name: 'panel-window', run: windows.createPanel },
  ]
}

/** 結束第一段（before-quit）：先停掉會產生新工作的來源，再依相依順序關閉資料庫。 */
export function stopSteps(services: MainServices): NamedStep[] {
  return [
    { name: 'plugin-signals', run: services.pluginSignals.dispose },
    { name: 'plugins', run: services.plugins.dispose },
    { name: 'window-visibility', run: services.visibility.dispose },
    { name: 'window-presence', run: services.presence.dispose },
    { name: 'plugin-catalog', run: services.pluginCatalog.dispose },
    { name: 'app-update', run: services.appUpdate.dispose },
    { name: 'presentation', run: services.presentation.clear },
    { name: 'permission', run: services.permission.shutdown },
    { name: 'growth', run: services.growth.dispose },
    { name: 'history', run: services.history.dispose },
    { name: 'project-routing', run: services.projectRouting.dispose },
    { name: 'pet-motion', run: services.motion.dispose },
    { name: 'pet-placement', run: services.placement.dispose },
    { name: 'panel-geometry', run: services.geometry.dispose },
    { name: 'preferences', run: services.preferences.dispose },
  ]
}

/** 結束第二段（will-quit）：伺服器留到這裡才關，等待中的 hook 才收得到第一段的回覆。 */
export function closeSteps(services: MainServices): NamedStep[] {
  return [
    { name: 'permission', run: services.permission.close },
    { name: 'desktop-shell', run: services.desktopShell.close },
    { name: 'presentation', run: services.presentation.close },
    { name: 'events', run: services.events.close },
  ]
}

/** 一個服務關閉失敗不能擋住後面的；資料庫沒關好會留下未合併的 WAL。 */
export function runTeardown(steps: readonly NamedStep[], logError: (message: string, error: unknown) => void): void {
  for (const { name, run } of steps) {
    try {
      void run()
    } catch (error) {
      logError(`Closing ${name} failed`, error)
    }
  }
}
