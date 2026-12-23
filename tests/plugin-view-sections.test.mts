import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPinia, setActivePinia } from 'pinia'
import { computed, nextTick, ref } from 'vue'
import { FakeStorage } from './support/agent-store-harness.mts'
import { fakeElectronAPI } from './support/fake-electron-api.mts'
import { findAll, mountComponent, textOf, type FakeNode } from './support/sfc-mount.mts'
import { installBackend } from '../src/backend.ts'
import type { ElectronAPI } from '#shared/ipc/contract.ts'
import { PLUGIN_PANEL_CONTROLLER, type PluginPanelController } from '../src/composables/plugin/context.ts'

Object.assign(globalThis, { localStorage: new FakeStorage() })
installBackend(fakeElectronAPI().api as ElectronAPI)

const { locale, t } = await import('../src/i18n.ts')
const { joinNames } = await import('#shared/utils/plugin-host-data.ts')
const { default: PluginTabContent } = await import('../src/components/status-panel/PluginTabContent.vue')
const { default: PluginDetail } = await import('../src/components/plugin-panel/PluginDetail.vue')
const { default: PluginInstallSheet } = await import('../src/components/plugin-panel/PluginInstallSheet.vue')
const { default: ConfirmDialog } = await import('../src/components/ui/ConfirmDialog.vue')

const byTestId = (root: FakeNode, id: string) => findAll(root, node => node.props['data-testid'] === id)
const byLabel = (root: FakeNode, label: string) => findAll(root, node => node.type === 'section' && node.props['aria-label'] === label)

function mountTab(sections: Record<string, boolean>) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const opened: string[] = []
  const mounted = mountComponent(PluginTabContent, {
    // 只提供分頁用到的欄位。
    tab: {
      pluginId: 'alpha', label: 'Alpha', iconUrl: '', sections,
      plugin: { id: 'alpha', currentVersion: '1.0.0', manifest: { contributes: {} } },
    },
    active: true,
    feed: [],
    loading: false,
    onOpenSettings: (id: string) => opened.push(id),
  }, app => app.use(pinia))
  return { ...mounted, opened }
}

test('the plugin tab renders each section only for a matching capability', () => {
  const sections = ['panelThemes', 'commands', 'feed', 'settings'] as const
  for (const enabled of [undefined, ...sections]) {
    const { root, unmount } = mountTab(enabled ? { [enabled]: true } : {})
    assert.deepEqual({
      panelThemes: byTestId(root, 'plugin-theme-tab').length === 1 && byTestId(root, 'plugin-panel-themes').length === 1,
      commands: byLabel(root, t('pluginCommandsHeading')).length === 1,
      feed: byLabel(root, t('pluginNotificationsHeading')).length === 1,
      settings: findAll(root, node => node.type === 'button' && textOf(node) === t('plugins.dashTabSettings')).length === 1,
    }, Object.fromEntries(sections.map(name => [name, name === enabled])), `only ${enabled ?? 'nothing'}`)
    unmount()
  }
})

test('the plugin tab settings button opens the settings of that plugin', () => {
  const { root, unmount, opened } = mountTab({ settings: true })
  const [button] = findAll(root, node => node.type === 'button' && textOf(node) === t('plugins.dashTabSettings'))
  const click = button.props.onClick as (event: unknown) => void
  click({})
  assert.deepEqual(opened, ['alpha'])
  unmount()
})

function mountDetail(section: string, patch: Record<string, unknown> = {}) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const plugin = {
    id: 'alpha', currentVersion: '1.0.0', status: 'enabled', development: false,
    preference: { enabled: true, muted: false, rateLimitPer10Min: 5, targetPetId: null, grantedHosts: [] },
    manifest: { permissions: {}, contributes: { panelThemes: [{}] } },
    ...patch,
  }
  const nothing = () => {}
  // 只提供詳情頁用到的成員。
  const controller = {
    shell: { pluginBusy: () => false, displayFingerprint: (value: string) => `[${value}]` },
    list: { enabledGlobally: ref(true), pluginName: () => 'Alpha', pluginIconUrl: () => null, hidePluginIcon: nothing, pluginStatusLabel: () => '', pluginStatusTone: () => 'neutral' },
    detail: {
      liveBadges: ref([]), eventSourceStatuses: ref([]), detailPlugin: computed(() => plugin), detailSection: ref(section), petOptions: ref([]),
      invokingCommandId: ref(''), closePluginDetail: nothing, requestReport: nothing, commandTitle: () => '', invokePluginCommand: nothing,
    },
    install: { requestRemove: nothing },
    settings: { pendingLeave: ref(null), confirmDiscardSettings: nothing },
    panelView: { openPluginPanelView: nothing },
    diagnostics: { diagnostics: ref([]) },
    preferences: { updatePluginPreference: nothing },
  } as unknown as PluginPanelController
  return mountComponent(PluginDetail, {}, app => app.use(pinia).provide(PLUGIN_PANEL_CONTROLLER, controller))
}

test('the plugin detail themes section hosts the shared theme list', () => {
  const { root, unmount } = mountDetail('themes')
  assert.equal(byTestId(root, 'plugin-panel-themes').length, 1)
  unmount()
})

test('the plugin detail shows the signature verdict and the key fingerprint', () => {
  const signed = mountDetail('overview', { signatureStatus: 'valid', signatureFingerprint: 'abc123' })
  assert.ok(textOf(signed.root).includes(t('pluginSignatureVerified')))
  assert.ok(textOf(signed.root).includes(t('pluginSignatureFingerprint', { fingerprint: '[abc123]' })))
  signed.unmount()
  const unsigned = mountDetail('overview', { signatureStatus: 'unsigned' })
  assert.ok(!textOf(unsigned.root).includes(t('pluginSignatureVerified')))
  unsigned.unmount()
})

/** 假節點沒有 DOM 查詢，記下對話框找哪個選擇器來放初始焦點。 */
async function initialFocusOf(root: FakeNode, role: string): Promise<string[]> {
  const [dialog] = findAll(root, node => node.props.role === role)
  const focused: string[] = []
  Object.assign(dialog, { querySelector: (selector: string) => ({ focus: () => focused.push(selector) }) })
  for (let round = 0; round < 4; round += 1) await nextTick()
  return focused
}

test('a confirm dialog focuses Cancel only when asked to, and marks both buttons', async () => {
  for (const [focusCancel, expected] of [[true, '[data-cancel]'], [false, '[data-confirm]']] as const) {
    const { root, unmount } = mountComponent(ConfirmDialog, { open: true, title: 'sure?', focusCancel })
    assert.deepEqual(await initialFocusOf(root, 'alertdialog'), [expected])
    assert.equal(findAll(root, node => node.type === 'button' && 'data-cancel' in node.props).length, 1)
    assert.equal(findAll(root, node => node.type === 'button' && 'data-confirm' in node.props).length, 1)
    unmount()
  }
})

function mountInstallSheet(plan: Record<string, unknown>, acknowledgements: string[] = []) {
  // 只提供安裝面板用到的成員。
  const controller = {
    shell: { busy: ref(false), displayFingerprint: (value?: string) => value ? `[${value}]` : '' },
    install: {
      pendingPlan: ref(null as unknown), pendingPluginName: ref('Alpha'),
      pendingPermissionSections: ref({ isUpdate: true, added: [], existing: [], existingCount: 0 }),
      installAcknowledgements: ref(acknowledgements), planKindLabel: () => '', confirmInstall: () => {},
    },
  }
  const mounted = mountComponent(PluginInstallSheet, {}, app => app.provide(PLUGIN_PANEL_CONTROLLER, controller as unknown as PluginPanelController))
  controller.install.pendingPlan.value = plan
  return mounted
}

test('installing over a changed signing key defaults focus to Cancel and shows both fingerprints', async () => {
  const { root, unmount } = mountInstallSheet({
    kind: 'update', developerMode: false, signatureStatus: 'valid', signatureChange: 'key-changed',
    signatureFingerprint: 'new-key', previousTrustedFingerprint: 'old-key', addedPermissions: [],
  })
  await nextTick()
  assert.deepEqual(await initialFocusOf(root, 'dialog'), ['[data-cancel]'])
  assert.ok(textOf(root).includes(t('pluginSignatureKeyChanged', { previous: '[old-key]', next: '[new-key]' })))
  unmount()
})

test('installing a plugin that could send readable data out names the data and the sites, and waits for the acknowledgement', async () => {
  const { root, unmount } = mountInstallSheet({
    kind: 'new', developerMode: false, signatureStatus: 'valid', signatureChange: 'first-trust', addedPermissions: [],
    dataEgress: { data: ['usage', 'stored'], hosts: ['a.example'], anySite: true },
  }, ['data-egress'])
  await nextTick()
  const data = joinNames([t('plugins.dataUsage'), t('plugins.dataStored')], locale.value)
  const hosts = joinNames(['a.example', t('plugins.egressAnySite')], locale.value)
  assert.ok(textOf(root).includes(t('plugins.ackReasonEgress', { data, hosts })), textOf(root))
  assert.deepEqual(findAll(root, node => 'data-confirm' in node.props).map(node => node.props.disabled), [true])
  unmount()
})

test('installing a plugin without signature risk defaults focus to the confirm button', async () => {
  const { root, unmount } = mountInstallSheet({ kind: 'new', developerMode: false, signatureStatus: 'valid', signatureChange: 'first-trust', addedPermissions: [] })
  await nextTick()
  assert.deepEqual(await initialFocusOf(root, 'dialog'), ['[data-confirm]'])
  unmount()
})
