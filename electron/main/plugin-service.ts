import type { PluginPanelResult } from '#shared/types/plugin.ts'
import { validatePluginPanelViewBounds, readPluginPanelRect } from '../plugin-panel-window.ts'
import { isPluginPanelPluginId } from '../plugin-panel-validation.ts'
import { isReadableEntry } from '../plugin-registry.ts'
import { createPluginOperations, installPlan, type PluginOperations } from './plugin-operations.ts'
import { createPluginContexts, revisionOf, type PluginContexts, type PluginContextsDeps } from './plugin-contexts.ts'
import { disposePluginSuite, type PluginSuite } from './plugin-suite.ts'
import { liveWindow, type WindowPair } from './window-pair.ts'

const OUTSIDE = { x: -1, y: -1, width: 0, height: 0 }

export interface PluginServiceDeps {
  windows: WindowPair
  codeRoot: PluginContextsDeps['codeRoot']
  dndEnabled(): boolean
  createSuite(
    contexts: PluginContexts,
    live: () => PluginSuite | null,
    sync: () => Promise<void>,
    disableCrashed: PluginOperations['disableCrashed'],
  ): PluginSuite
  onSkinsChanged(removedPetIds: string[]): void
  onSynced(): void
}

export interface PluginService extends Omit<PluginOperations, 'disableCrashed'> {
  contexts: PluginContexts
  /** 啟動前、啟動失敗與結束後都是 null。 */
  suite(): PluginSuite | null
  start(): Promise<void>
  /** 偏好、安裝或授權改變之後，把所有控制器帶到新的狀態。 */
  sync(): Promise<void>
  openPanelView(pluginId: string, openToken: number, frame: unknown, content: unknown): Promise<PluginPanelResult<{ opened: true; openToken: number }>>
  dispose(): void
}

export function createPluginService(deps: PluginServiceDeps): PluginService {
  const developerSourceFolders = new Map<string, string>()
  const reloading = new Set<string>()
  let current: PluginSuite | null = null
  const live = () => current

  const contexts = createPluginContexts({
    stores: live,
    codeRoot: deps.codeRoot,
    dndEnabled: deps.dndEnabled,
    isDevelopment: pluginId => developerSourceFolders.has(pluginId),
    reportLimit: (pluginId, source) => current?.broker.recordSystemDiagnostic(pluginId, 'too_many_enabled', source),
  })

  const { disableCrashed, ...operations } = createPluginOperations({
    suite: live,
    contexts,
    sync: () => sync(),
    sourceFolders: developerSourceFolders,
  })

  async function start(): Promise<void> {
    if (current) return
    current = deps.createSuite(contexts, live, sync, disableCrashed)
    await contexts.refresh()
    try { current?.themes.sweep() } catch {}
    syncThemes()
  }

  function syncThemes(): void {
    const registry = current?.registry.read()
    // 佈景同步會清掉已移除插件的圖片；讀不到清單時維持現狀。
    if (!registry) return
    current?.themes.sync({
      registry: registry.map(item => ({
        id: item.id, status: item.status, ...(isReadableEntry(item) ? { revision: revisionOf(item), root: deps.codeRoot(item) } : { revision: '', root: '' }),
      })),
      contexts: contexts.all(),
      pluginsEnabled: contexts.preferences()?.pluginsEnabled === true,
    })
  }

  async function reloadDeveloperPlugin(pluginId: string, sourceFolder: string): Promise<void> {
    const suite = current
    const wanted = () => current === suite && developerSourceFolders.get(pluginId) === sourceFolder
      && suite?.preferences.get().developerMode === true
    if (!suite || reloading.has(pluginId) || !wanted()) return
    const report = (error: 'invalid_request' | 'not_permitted') => suite.broker.recordSystemDiagnostic(pluginId, error, 'developer.reload')
    reloading.add(pluginId)
    try {
      const planned = await suite.registry.planInstallDirectory(sourceFolder)
      if (!planned.ok) {
        report('invalid_request')
        return
      }
      const plan = planned.value
      const { token } = plan
      const refused = plan.pluginId !== pluginId || plan.kind === 'incompatible' ? 'invalid_request' : plan.requiresReconsent ? 'not_permitted' : null
      if (refused) {
        suite.registry.discardPlan(token)
        report(refused)
        return
      }
      // 讀資料夾期間可能被移除、改裝成別的來源，或關掉開發者模式。
      if (!wanted()) {
        suite.registry.discardPlan(token)
        return
      }
      if (!installPlan(contexts, suite, token).ok) {
        suite.registry.discardPlan(token)
        report('invalid_request')
        return
      }
      await sync()
    } catch {
      report('invalid_request')
    } finally {
      reloading.delete(pluginId)
    }
  }

  function syncDeveloperWatchers(watcher: PluginSuite['developerWatcher']): void {
    if (contexts.preferences()?.developerMode !== true) {
      watcher.clear()
      return
    }
    for (const [pluginId, folder] of developerSourceFolders) {
      if (!watcher.isWatching(pluginId, folder)) watcher.watch(pluginId, folder, () => reloadDeveloperPlugin(pluginId, folder))
    }
  }

  async function sync(): Promise<void> {
    const before = [...contexts.all().keys()]
    const { removedPetIds, catalogChanged } = await contexts.refresh()
    const suite = current
    if (suite) {
      for (const pluginId of new Set([...before, ...contexts.all().keys()])) {
        const context = contexts.get(pluginId)
        if (!context?.enabled || !context.pluginsEnabled) suite.localPorts.clearPlugin(pluginId)
      }
      syncThemes()
    }
    if (catalogChanged) deps.onSkinsChanged(removedPetIds)
    if (suite) {
      suite.badges.syncEnabledPlugins()
      syncDeveloperWatchers(suite.developerWatcher)
      suite.panelView.closeIfNotAllowed((pluginId, revision) => Boolean(
        contexts.get(pluginId)?.manifest.contributes.panelView && contexts.root(pluginId)
        && (contexts.revision(pluginId) ?? '') === revision,
      ))
      suite.host.sync(contexts.hostDescriptors())
    }
    deps.onSynced()
  }

  const openPanelView: PluginService['openPanelView'] = async (pluginId, openToken, frame, content) => {
    const context = contexts.get(pluginId)
    const panelView = context?.manifest.contributes.panelView
    if (!context || !panelView) return { ok: false, error: 'not_permitted' }
    const panel = liveWindow(deps.windows.panel())
    const controller = current?.panelView
    if (!isPluginPanelPluginId(pluginId) || !contexts.root(pluginId) || !panel || !controller) return { ok: false, error: 'disabled' }
    if (!panel.isVisible()) return { ok: false, error: 'panel_unavailable' }
    if (!controller.canOpenToken(openToken)) return { ok: false, error: 'invalid_request' }
    const { width, height } = panel.getContentBounds()
    const bounds = validatePluginPanelViewBounds(readPluginPanelRect(frame) ?? OUTSIDE, readPluginPanelRect(content) ?? OUTSIDE, { width, height })
    if (!bounds) return { ok: false, error: 'panel_unavailable' }
    controller.close('replaced')
    return controller.open({
      pluginId,
      entry: panelView.entry,
      revision: contexts.revision(pluginId) ?? '',
      openToken,
      bounds,
    })
  }

  return {
    contexts,
    suite: live,
    start,
    sync,
    openPanelView,
    ...operations,
    dispose: () => {
      const suite = current
      // 先清空再釋放：釋放過程觸發的回呼就會看到「已停用」。
      current = null
      if (suite) disposePluginSuite(suite, contexts.clear)
      else contexts.clear()
    },
  }
}
