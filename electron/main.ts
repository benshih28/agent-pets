// 必須是第一個 import：ES 模組依 import 順序執行，啟動標記要在其他大型模組載入前寫好。
import { hookStartupMarker } from './main/early-hook-startup-marker.ts'
import { app, BrowserWindow, ipcMain, powerMonitor, protocol, screen, session } from 'electron'
import { agentConfigEnvReady, createAgentConfigEnvironment } from './agent-config-dirs.ts'
import { shouldDisableDevHardwareAcceleration } from './dev-runtime.ts'
import { flushMainLog, logMain, teeConsoleToLog } from './diagnostics/main-log.ts'
import { acquireRunMarker } from './diagnostics/session-marker.ts'
import { t } from './i18n.ts'
import { refreshAgentConfigIntegrations, refreshInstalledIntegrationScripts } from './integrations/registry.ts'
import { registerPluginViewIpc } from './ipc/plugin-view.ts'
import { registerIpc } from './ipc/register.ts'
import { appUserDataPaths } from './main/app-user-data.ts'
import { installChildProcessGoneLogger, installCrashGuard } from './main/crash-guard.ts'
import { createIpcHandlers } from './main/ipc-handlers.ts'
import { closeSteps, runTeardown, startupSteps, stopSteps } from './main/lifecycle.ts'
import { createMainServices } from './main/services.ts'
import { createShutdownCoordinator } from './main/shutdown.ts'
import { createStartupRunner } from './main/startup-runner.ts'
import { showSystemNotice } from './main/system-notice.ts'
import { acquireSingleInstanceLock, relaunchApp } from './relaunch.ts'
import { configureSetupEnvironment } from './setup-environment.ts'

// Installed first so a failure in any later service cannot surface Electron's native crash dialog or silently kill the tray app.
teeConsoleToLog()
// Installers and window state reach Electron only through this seam so the installers can also run from the CLI and tests.
// macOS／Linux 從 Dock 啟動時看不到 shell 設定檔的 CLAUDE_CONFIG_DIR 等變數，啟動就先在背景問 login shell。
const agentConfigEnvironment = createAgentConfigEnvironment()
void agentConfigEnvironment.ready()
configureSetupEnvironment({
  appData: () => app.getPath('appData'),
  userData: () => app.getPath('userData'),
  isPackaged: () => app.isPackaged,
  resourcesPath: () => process.resourcesPath,
  agentConfigEnv: () => agentConfigEnvironment.snapshot(),
  agentConfigEnvReady: () => agentConfigEnvironment.ready(),
})

const runMarker = acquireRunMarker(appUserDataPaths().logs)
const crashGuard = installCrashGuard({
  log: (level, message, detail) => {
    if (level === 'error') console.error(message, ...(detail === undefined ? [] : [detail]))
    else console.warn(message)
  },
  onUserVisibleError: () => {
    if (app.isReady()) showSystemNotice(t('reliability.crash.toastTitle'), t('reliability.crash.toastBody'))
  },
  onEscalate: () => { void offerRestartAfterCrashes() },
})
installChildProcessGoneLogger(app, (_level, message) => console.error(message))

// Enforce the renderer sandbox even if a BrowserWindow option regresses; must run before app readiness.
app.enableSandbox()
// Chromium's GPU process can access-violate on some Windows drivers under the Vite renderer; safe mode is explicit and development-only.
if (shouldDisableDevHardwareAcceleration(
  process.platform,
  app.isPackaged,
  process.env.VITE_DEV_SERVER_URL,
  process.env.AGENT_PETS_GPU_SAFE_MODE,
)) {
  app.disableHardwareAcceleration()
  console.info('Hardware acceleration disabled for Windows development safe mode')
}
// node:sqlite is behind Electron's experimental switch; keeping it in main avoids renderer access to the database.
app.commandLine.appendSwitch('experimental-sqlite')
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'agent-pets',
    // corsEnabled 讓面板能從 agent-pets://panel-theme 載入主題字型（一律是 CORS 請求）；
    // 只有這條路由送出 Access-Control-Allow-Origin，且只給受信任的面板來源。
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
  },
])

const services = createMainServices({ hookMarker: hookStartupMarker })
const { windows, presence, dialogs } = services

const startup = createStartupRunner((level, message, detail) => {
  console.error(message, ...(detail === undefined ? [] : [detail]))
  logMain(level, 'startup', message)
})
services.diagnostics.register({
  startup: startup.report,
  crashGuard: crashGuard.stats,
  previousRunUnclean: () => runMarker.previousRunUnclean,
})

const shutdown = createShutdownCoordinator({
  // Debounced position writes must land before the stores close or the app exits.
  flush: services.placement.flush,
  pendingWork: services.history.pendingScan,
  teardown: () => {
    services.beginQuit()
    runMarker.clear()
    hookStartupMarker.clear()
    runTeardown(stopSteps(services), console.error)
    flushMainLog()
  },
  quit: () => app.quit(),
  log: (message, error) => console.error(message, error),
})

const closeServices = () => runTeardown(closeSteps(services), console.error)

/** `app.exit` 不會觸發 before-quit／will-quit，所以先自己走完兩段關閉。 */
function exitNow(code: number): void {
  shutdown.runNow()
  closeServices()
  app.exit(code)
}

function relaunchNow(): void {
  relaunchApp(app)
  exitNow(0)
}

// Async so a relaunched instance can wait for the old process to release the lock without blocking the main thread.
const singleInstanceLock: Promise<boolean> = acquireSingleInstanceLock(
  () => app.requestSingleInstanceLock(),
  { argv: process.argv },
).then(acquired => {
  if (!acquired) {
    hookStartupMarker.clear()
    app.quit()
  } else {
    // 拿到鎖就只剩本程序：接手 --relaunch 時舊實例（可能還活著）留下或沒寫的標記。
    hookStartupMarker.claim()
    app.on('second-instance', presence.showPet)
  }
  return acquired
})

let markIpcReady!: () => void
const ipcReady = new Promise<void>(resolve => { markIpcReady = resolve })

// Offered once per run; never relaunches on its own.
async function offerRestartAfterCrashes(): Promise<void> {
  try {
    if (!app.isReady()) return
    const { response } = await dialogs.showMessageBox(null, {
      type: 'warning',
      title: t('reliability.crash.escalateTitle'),
      message: t('reliability.crash.escalateMessage'),
      buttons: [t('reliability.crash.escalateRestart'), t('reliability.crash.escalateContinue')],
      defaultId: 0,
      cancelId: 1,
    })
    if (response === 0) relaunchNow()
  } catch {}
}

async function showStartupFailureDialog(): Promise<void> {
  try {
    const { response } = await dialogs.showMessageBox(null, {
      type: 'error',
      title: t('reliability.startup.failedTitle'),
      message: t('reliability.startup.failedMessage'),
      buttons: [t('reliability.startup.retry'), t('reliability.startup.quit')],
      defaultId: 0,
      cancelId: 1,
    })
    if (response === 0) relaunchNow()
    else app.quit()
  } catch {}
}

function refreshIntegrations(): string {
  const token = refreshInstalledIntegrationScripts(app.getVersion(), { deferAgentConfig: true })
  // 改寫 agent 設定目錄裡的檔案要等目錄解析完，不阻塞啟動。
  void agentConfigEnvReady().then(() => refreshAgentConfigIntegrations(app.getVersion()))
  return token
}

function registerAllIpc(): void {
  registerPluginViewIpc(ipcMain, () => services.plugins.suite()?.panelView ?? null)
  registerIpc(ipcMain, {
    pet: windows.pet,
    panel: windows.panel,
    isTrustedUrl: services.page.isTrustedUrl,
  }, createIpcHandlers(services, { exit: exitNow }), ipcReady)
}

function onServicesReady(): void {
  void services.petImport.recoverStale().catch(() => undefined)
  markIpcReady()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) windows.ensure()
    else presence.showPet()
  })
}

async function bootstrapApp(): Promise<void> {
  if (!(await singleInstanceLock)) return

  if (runMarker.previousRunUnclean) {
    logMain('warn', 'startup', 'previous run did not exit cleanly')
    showSystemNotice(t('reliability.unclean.title'), t('reliability.unclean.body'))
  }

  session.defaultSession.setPermissionCheckHandler(() => false)
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false)
  })

  await startup.run(startupSteps(services, {
    electron: { protocol, powerMonitor, screen },
    refreshIntegrations,
    registerIpc: registerAllIpc,
    afterServices: onServicesReady,
  }))
  // Services start independently; only offer retry/quit when nothing visible could be created.
  if (!windows.pet()) await showStartupFailureDialog()
}

app.whenReady().then(bootstrapApp).catch(async error => {
  markIpcReady()
  startup.log('error', 'Application bootstrap failed', error)
  hookStartupMarker.clear()
  try {
    windows.createPet()
  } catch (windowError) {
    startup.log('error', 'Fallback pet window failed', windowError)
  }
  await showStartupFailureDialog()
})

app.on('before-quit', event => {
  services.beginQuit()
  shutdown.onBeforeQuit(event)
})
app.on('will-quit', closeServices)

// Agent Pets is a tray application on every supported desktop platform.
// Hiding or closing its windows must not stop hooks or background status.
app.on('window-all-closed', () => {
})
