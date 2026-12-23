import type { PluginPanelPlugin, PluginPanelResult, PluginInstancePreferences, PluginPreferences } from '#shared/types/plugin.ts'
import { canEnablePluginWithinLimit } from '../plugin-host-selection.ts'
import { pluginPanelErrorCode } from '../plugin-panel-validation.ts'
import { isReadableEntry } from '../plugin-registry.ts'
import type { PluginContexts } from './plugin-contexts.ts'
import type { PluginSuite } from './plugin-suite.ts'

/** 使用者對這次安裝另外同意的事。 */
export interface PluginInstallConsent {
  permissions: boolean
  signature: boolean
}

export interface PluginOperationsDeps {
  suite(): PluginSuite | null
  contexts: Pick<PluginContexts, 'get' | 'all' | 'preferences' | 'markEnabled' | 'markDisabled' | 'retire' | 'panelSnapshot'>
  sync(): Promise<void>
  /** 插件 id → 開發資料夾；只有本次執行中從資料夾安裝的插件。 */
  sourceFolders: Map<string, string>
}

/** 使用者對插件做的每個改動，從驗證到同步都在這裡走完；呼叫端只驗證輸入。 */
export interface PluginOperations {
  install(token: string, consent: PluginInstallConsent): Promise<PluginPanelResult<PluginPanelPlugin>>
  remove(pluginId: string, keepData: boolean): Promise<PluginPanelResult<{ removed: true; keptData: boolean }>>
  updatePlugin(pluginId: string, patch: Record<string, unknown>): Promise<PluginPanelResult<PluginPreferences>>
  updateGlobal(patch: Record<string, unknown>): Promise<PluginPanelResult<PluginPreferences>>
  /** 連續當機後停用；回傳停用狀態有沒有完整寫入磁碟。 */
  disableCrashed(pluginId: string): boolean
}

const UNAVAILABLE = { ok: false as const, error: 'plugin_service_unavailable' as const }

function failure(error: unknown) {
  return { ok: false as const, error: pluginPanelErrorCode(error) }
}

type InstallationMemory = {
  [K in keyof PluginSuite]: PluginSuite[K] extends { clearPlugin(pluginId: string): void } ? K : never
}[keyof PluginSuite]

/** 記得住某次安裝的控制器；新增一個有 clearPlugin 的控制器時，漏列就不會通過型別檢查。 */
export const INSTALLATION_MEMORY: Readonly<Record<InstallationMemory, true>> = {
  hostGrants: true, localPorts: true, externalLinks: true, network: true, commands: true, messageGuard: true, feed: true,
  badges: true, eventSource: true, broker: true,
}

/**
 * 清單一換成別的安裝（或沒有了），上一次安裝就不能再做任何事，各控制器也不留它記住的東西：
 * 例如通知的去重紀錄讀得回來，等於把舊版讀到的資料交給權限不同的新版。
 */
function endInstallation(contexts: Pick<PluginContexts, 'retire'>, suite: PluginSuite, pluginId: string): void {
  contexts.retire(pluginId)
  for (const name of Object.keys(INSTALLATION_MEMORY) as InstallationMemory[]) suite[name].clearPlugin(pluginId)
}

/** 唯一的安裝入口：清單一寫成，上一次安裝就跟著結束。 */
export function installPlan(contexts: Pick<PluginContexts, 'retire'>, suite: PluginSuite, token: string, consent?: PluginInstallConsent) {
  const installed = suite.registry.install(token, consent?.permissions, consent?.signature)
  if (installed.ok) endInstallation(contexts, suite, installed.value.id)
  return installed
}

/** 撤銷啟用與網域；回傳被換掉的值，後面的步驟失敗時用來還原。 */
function revokeConsent(suite: PluginSuite, pluginId: string): PluginInstancePreferences {
  return suite.preferences.updatePlugin(pluginId, { enabled: false, grantedHosts: [] }).replaced
}

function restoreConsent(suite: PluginSuite, pluginId: string, revoked: PluginInstancePreferences | null): void {
  if (!revoked) return
  const { enabled, grantedHosts } = revoked
  try { suite.preferences.updatePlugin(pluginId, { enabled, grantedHosts }) } catch {}
}

export function createPluginOperations(deps: PluginOperationsDeps): PluginOperations {
  const { contexts, sourceFolders } = deps

  /** 看不懂紀錄的也算；清單讀不到時，還在執行的一定裝過，要能停用。 */
  function isInstalled(suite: PluginSuite, pluginId: string): boolean {
    return suite.registry.read()?.some(item => item.id === pluginId) ?? contexts.get(pluginId) !== null
  }

  function withSuite<T>(run: (suite: PluginSuite) => Promise<PluginPanelResult<T>>): Promise<PluginPanelResult<T>> {
    const suite = deps.suite()
    return suite ? run(suite) : Promise.resolve(UNAVAILABLE)
  }

  const install: PluginOperations['install'] = (token, consent) => withSuite(async suite => {
    const plan = suite.registry.plan(token)
    if (!plan || plan.kind === 'incompatible') return { ok: false, error: 'plan_not_found' }
    const { pluginId } = plan
    // 空的更新只確認偏好檔寫得進去，避免裝好了卻無法啟用。
    const registered = suite.registry.read()
    if (!registered) return { ok: false, error: 'registry_unavailable' }
    const previous = registered.find(item => item.id === pluginId)
    let revoked: PluginInstancePreferences | null = null
    try {
      // 看不懂紀錄就無法確認是同一個插件，所以啟用與網域要使用者重新同意。
      if (previous && !isReadableEntry(previous)) revoked = revokeConsent(suite, pluginId)
      else suite.preferences.updatePlugin(pluginId, {})
      // 沒安裝的插件不該有秘密；上次移除時沒刪成的在這裡補刪，刪不掉就不裝。
      if (!previous) suite.secrets.remove(pluginId)
    } catch (error) {
      return failure(error)
    }
    const installed = installPlan(contexts, suite, token, consent)
    if (!installed.ok) {
      restoreConsent(suite, pluginId, revoked)
      return { ok: false, error: installed.error }
    }
    if (installed.sourceFolder) sourceFolders.set(pluginId, installed.sourceFolder)
    else {
      sourceFolders.delete(pluginId)
      suite.developerWatcher.unwatch(pluginId)
    }
    await deps.sync()
    const snapshot = await contexts.panelSnapshot()
    if (!snapshot.ok) return snapshot
    const plugin = snapshot.value.plugins.find(item => item.id === pluginId)
    return plugin ? { ok: true, value: plugin } : { ok: false, error: 'plugin_action_failed' }
  })

  // 提交點是 registry 寫入：它失敗時什麼都沒少；成功之後的清理一定做完，再回報第一個失敗。
  const remove: PluginOperations['remove'] = (pluginId, keepData) => withSuite(async suite => {
    const registered = suite.registry.read()
    if (!registered) return { ok: false, error: 'registry_unavailable' }
    const entry = registered.find(item => item.id === pluginId)
    if (!entry) return { ok: false, error: 'plugin_not_found' }
    let revoked: PluginInstancePreferences | null = null
    // 看不懂紀錄的插件無法和之後裝的比對，保留的只有資料。
    if (!keepData || !isReadableEntry(entry)) {
      // 先撤銷再移除：之後就算偏好刪不掉，重裝的插件也不會自動啟用或繼承網域。
      try { revoked = revokeConsent(suite, pluginId) } catch (error) { return failure(error) }
    }
    const removed = suite.registry.remove(pluginId, keepData)
    if (!removed.ok) {
      restoreConsent(suite, pluginId, revoked)
      return { ok: false, error: removed.error }
    }
    endInstallation(contexts, suite, pluginId)
    sourceFolders.delete(pluginId)
    suite.developerWatcher.unwatch(pluginId)
    suite.broker.removePlugin(pluginId, keepData)
    suite.themes.removePlugin(pluginId)
    let failed: ReturnType<typeof failure> | null = null
    if (keepData) {
      // 不保留資料時，秘密檔已隨插件目錄一起刪掉。
      try { suite.secrets.remove(pluginId) } catch (error) { failed = failure(error) }
    } else {
      try { suite.preferences.removePlugin(pluginId) } catch (error) { failed = failure(error) }
      suite.feed.clear(pluginId)
    }
    await deps.sync()
    return failed ?? { ok: true, value: removed.value }
  })

  const updatePlugin: PluginOperations['updatePlugin'] = (pluginId, patch) => withSuite(async suite => {
    if (!isInstalled(suite, pluginId)) return { ok: false, error: 'invalid_request' }
    try {
      if (patch.enabled === true && contexts.get(pluginId)?.enabled !== true) {
        const enabledCount = [...contexts.all().values()].filter(context => context.enabled).length
        const maximum = contexts.preferences()?.resources.maxEnabledPlugins ?? 0
        if (!canEnablePluginWithinLimit(false, enabledCount, maximum)) return { ok: false, error: 'too_many_enabled' }
      }
      const { preferences, replaced } = suite.preferences.updatePlugin(pluginId, patch)
      if (typeof patch.enabled === 'boolean') {
        // 執行需要偏好開啟，而且 registry 不是停用：啟用要兩邊都寫成，停用只要偏好寫成就已生效。
        if (!suite.registry.setStatus(pluginId, patch.enabled ? 'enabled' : 'installed') && patch.enabled) {
          suite.preferences.updatePlugin(pluginId, replaced)
          return { ok: false, error: 'registry_unavailable' }
        }
        if (patch.enabled) contexts.markEnabled(pluginId)
        else contexts.markDisabled(pluginId)
      }
      await deps.sync()
      return { ok: true, value: preferences }
    } catch (error) {
      return failure(error)
    }
  })

  const updateGlobal: PluginOperations['updateGlobal'] = patch => withSuite(async suite => {
    try {
      const preferences = suite.preferences.updateGlobal(patch)
      await deps.sync()
      return { ok: true, value: preferences }
    } catch (error) {
      return failure(error)
    }
  })

  function disableCrashed(pluginId: string): boolean {
    const suite = deps.suite()
    if (!suite) return false
    let saved = false
    try { saved = suite.registry.setStatus(pluginId, 'disabled_crashed') } catch {}
    try { suite.preferences.updatePlugin(pluginId, { enabled: false }) } catch { saved = false }
    contexts.markDisabled(pluginId)
    // 由宿主的當機回呼呼叫，延後同步才不會在回呼裡重入宿主。
    setTimeout(() => { void deps.sync() }, 0)
    return saved
  }

  return { install, remove, updatePlugin, updateGlobal, disableCrashed }
}
