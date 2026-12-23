import type { PluginPanelPlugin, PluginPanelResult, PluginPreferences } from '#shared/types/plugin.ts'
import { canEnablePluginWithinLimit } from '../plugin-host-selection.ts'
import { pluginPanelErrorCode } from '../plugin-panel-validation.ts'
import type { PluginContexts } from './plugin-contexts.ts'
import type { PluginSuite } from './plugin-suite.ts'

/** 使用者對這次安裝另外同意的事。 */
export interface PluginInstallConsent {
  permissions: boolean
  signature: boolean
}

export interface PluginOperationsDeps {
  suite(): PluginSuite | null
  contexts: Pick<PluginContexts, 'get' | 'all' | 'preferences' | 'markEnabled' | 'markDisabled' | 'panelSnapshot'>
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

function isInstalled(suite: PluginSuite, pluginId: string): boolean {
  return suite.registry.list().some(entry => entry.id === pluginId)
}

/** 插件移除後，各控制器不留任何以它的 id 記住的限流、冷卻或佈景；重新安裝等於第一次安裝。 */
function forgetPlugin(suite: PluginSuite, pluginId: string): void {
  const { hostGrants, localPorts, externalLinks, network, commands, messageGuard, feed, themes } = suite
  for (const memory of [hostGrants, localPorts, externalLinks, network, commands, messageGuard, feed]) memory.clearPlugin(pluginId)
  themes.removePlugin(pluginId)
}

export function createPluginOperations(deps: PluginOperationsDeps): PluginOperations {
  const { contexts, sourceFolders } = deps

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
    try {
      suite.preferences.updatePlugin(pluginId, {})
      // 沒安裝的插件不該有秘密；上次移除時沒刪成的在這裡補刪，刪不掉就不裝。
      if (!registered.some(entry => entry.id === pluginId)) suite.secrets.remove(pluginId)
    } catch (error) {
      return failure(error)
    }
    const installed = suite.registry.install(token, consent.permissions, consent.signature)
    if (!installed.ok) return { ok: false, error: installed.error }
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
    if (!isInstalled(suite, pluginId)) return { ok: false, error: 'plugin_not_found' }
    const { enabled, grantedHosts } = suite.preferences.getPlugin(pluginId)
    if (!keepData) {
      // 先撤銷再移除：之後就算偏好刪不掉，重裝的插件也不會自動啟用或繼承網域。
      try { suite.preferences.updatePlugin(pluginId, { enabled: false, grantedHosts: [] }) } catch (error) { return failure(error) }
    }
    const removed = suite.registry.remove(pluginId, keepData)
    if (!removed.ok) {
      if (!keepData) {
        try { suite.preferences.updatePlugin(pluginId, { enabled, grantedHosts }) } catch {}
      }
      return { ok: false, error: removed.error }
    }
    sourceFolders.delete(pluginId)
    suite.developerWatcher.unwatch(pluginId)
    suite.broker.removePlugin(pluginId, keepData)
    forgetPlugin(suite, pluginId)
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
      const previous = suite.preferences.getPlugin(pluginId)
      const preferences = suite.preferences.updatePlugin(pluginId, patch)
      if (typeof patch.enabled === 'boolean') {
        // 執行需要偏好開啟，而且 registry 不是停用：啟用要兩邊都寫成，停用只要偏好寫成就已生效。
        if (!suite.registry.setStatus(pluginId, patch.enabled ? 'enabled' : 'installed') && patch.enabled) {
          suite.preferences.updatePlugin(pluginId, previous)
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
