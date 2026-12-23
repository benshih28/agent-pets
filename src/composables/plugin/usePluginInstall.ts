import { computed, ref, watch, type ComputedRef, type Ref } from 'vue'
import { backend } from '#src/backend.ts'
import { locale, t } from '#src/i18n.ts'
import type { TranslationKey } from '#shared/i18n.ts'
import type { PluginInstallPlan, PluginPanelPlugin } from '#shared/types/plugin.ts'
import type { PluginCatalogPanelItem } from '#shared/types/plugin-catalog.ts'
import { installAcknowledgementReasons, permissionUnitsOfPlan } from '#src/utils/plugin-permissions.ts'
import { toPermissionGroupViews, type PermissionGroupView } from '#src/utils/plugin-permission-copy.ts'
import { pluginScope, type PluginBusyScopes, type PluginPanelFeedback, type RunPluginAction } from '#src/composables/plugin/panel-deps.ts'

export interface PluginInstallDeps {
  enabledGlobally: ComputedRef<boolean>
  catalogLoadedAt: Ref<number | null>
  updatableItems: ComputedRef<PluginCatalogPanelItem[]>
  busy: Pick<PluginBusyScopes, 'isBusy'>
  feedback: Pick<PluginPanelFeedback, 'setError' | 'setStatus'>
  runPluginAction: RunPluginAction
  pluginName(plugin: PluginPanelPlugin): string
  loadPluginCatalog(options?: { silent?: boolean }): Promise<void>
  enableInstalledPlugin(pluginId: string): Promise<void>
  refreshPanel(): Promise<void>
}

const PLAN_KIND_LABELS = {
  new: 'pluginInstallNew',
  update: 'pluginInstallUpdate',
  downgrade: 'pluginInstallDowngrade',
  reinstall: 'pluginInstallReinstall',
  incompatible: 'pluginIncompatible',
} as const satisfies Record<PluginInstallPlan['kind'], TranslationKey>

export function usePluginInstall(deps: PluginInstallDeps) {
  const { enabledGlobally, catalogLoadedAt, updatableItems, pluginName, loadPluginCatalog, enableInstalledPlugin, refreshPanel } = deps
  const { isBusy } = deps.busy
  const { runPluginAction } = deps
  const { setError, setStatus } = deps.feedback

  const pendingPlan = ref<PluginInstallPlan | null>(null)
  const updateQueue = ref<PluginCatalogPanelItem[]>([])
  const pendingRemove = ref<PluginPanelPlugin | null>(null)
  const keepData = ref(false)

  const hasCompatiblePlan = computed(() => Boolean(pendingPlan.value && pendingPlan.value.kind !== 'incompatible'))
  const pendingPluginName = computed(() => pendingPlan.value?.name?.[locale.value] ?? pendingPlan.value?.pluginId ?? '')

  function planKindLabel(plan: PluginInstallPlan): string {
    return t(PLAN_KIND_LABELS[plan.kind])
  }

  const pendingPermissionSections = computed(() => {
    const plan = pendingPlan.value
    if (!plan) return { isUpdate: false, added: [] as PermissionGroupView[], existing: [] as PermissionGroupView[], existingCount: 0 }
    const units = permissionUnitsOfPlan(plan)
    const isUpdate = plan.requiresReconsent && plan.addedPermissions.length > 0
    if (!isUpdate) return { isUpdate: false, added: toPermissionGroupViews(units), existing: [], existingCount: 0 }
    const added = new Set(plan.addedPermissions)
    const existingUnits = units.filter(unit => !added.has(unit))
    return {
      isUpdate: true,
      added: toPermissionGroupViews(plan.addedPermissions),
      existing: toPermissionGroupViews(existingUnits),
      existingCount: existingUnits.length,
    }
  })
  const installAcknowledgements = computed(() => installAcknowledgementReasons(pendingPlan.value))

  async function planFrom(
    pick: () => Promise<
      | { ok: true; value: PluginInstallPlan }
      | { ok: false; error: string; cancelled?: boolean; diagnostic?: string }
      | undefined
    >,
    options: { clearPlan: boolean; withDiagnostic?: boolean },
  ): Promise<void> {
    const scope = 'install'
    if (isBusy(scope)) return
    if (options.clearPlan) pendingPlan.value = null
    await runPluginAction(scope, pick, plan => { pendingPlan.value = plan }, (code, result) => {
      if (!result?.cancelled) setError(code, undefined, options.withDiagnostic ? result?.diagnostic : undefined)
    })
  }

  async function selectArchive(): Promise<void> {
    await planFrom(async () => backend()?.selectPluginArchive(), { clearPlan: true })
  }

  async function selectDeveloperFolder(): Promise<void> {
    await planFrom(async () => backend()?.selectPluginFolder(), { clearPlan: true, withDiagnostic: true })
  }

  async function installCatalogPlugin(item: PluginCatalogPanelItem): Promise<void> {
    await planFrom(
      async () => backend()?.installPluginFromCatalog(item.plugin.id, item.latestVersion.version),
      { clearPlan: false },
    )
  }

  // 更新佇列逐一開啟確認 Sheet，絕不跳過同意。
  async function installNextQueuedUpdate(): Promise<void> {
    const next = updateQueue.value[0]
    if (!next) return
    updateQueue.value = updateQueue.value.slice(1)
    await installCatalogPlugin(next)
  }

  async function updateAllCatalogPlugins(): Promise<void> {
    if (pendingPlan.value) return
    updateQueue.value = updatableItems.value
    await installNextQueuedUpdate()
  }

  watch(pendingPlan, plan => {
    if (!plan && updateQueue.value.length) void installNextQueuedUpdate()
  })

  async function confirmInstall(): Promise<void> {
    const plan = pendingPlan.value
    const scope = 'install'
    if (!plan || plan.kind === 'incompatible' || isBusy(scope)) return
    await runPluginAction(scope, () => backend()?.installPluginPlan(
      plan.token,
      plan.requiresReconsent,
      plan.requiresSignatureConfirmation === true,
    ), async installed => {
      pendingPlan.value = null
      if (catalogLoadedAt.value) void loadPluginCatalog({ silent: true })
      setStatus(
        enabledGlobally.value
          ? t('pluginInstallSucceeded', { name: pluginName(installed) })
          : t('plugins.installSucceededGlobalOff', { name: pluginName(installed) }),
        { label: t(enabledGlobally.value ? 'plugins.enableNow' : 'plugins.enableAll'), run: () => void enableInstalledPlugin(installed.id) },
      )
      await refreshPanel()
    })
  }

  function requestRemove(plugin: PluginPanelPlugin): void {
    pendingRemove.value = plugin
    keepData.value = true
  }

  async function confirmRemove(): Promise<void> {
    const plugin = pendingRemove.value
    const scope = pluginScope(plugin?.id ?? '')
    if (!plugin || isBusy(scope)) return
    await runPluginAction(scope, () => backend()?.removeInstalledPlugin(plugin.id, keepData.value), async () => {
      pendingRemove.value = null
      setStatus(t('pluginRemoveSucceeded'))
      await refreshPanel()
    }, code => {
      // 移除可能已經生效、只是後續清理失敗，所以失敗也要重讀清單。
      setError(code)
      void refreshPanel()
    })
  }

  return {
    pendingPlan,
    updateQueue,
    pendingRemove,
    keepData,
    hasCompatiblePlan,
    pendingPluginName,
    pendingPermissionSections,
    installAcknowledgements,
    planKindLabel,
    selectArchive,
    selectDeveloperFolder,
    installCatalogPlugin,
    updateAllCatalogPlugins,
    confirmInstall,
    requestRemove,
    confirmRemove,
  }
}
