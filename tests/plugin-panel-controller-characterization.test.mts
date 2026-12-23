import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { isProxy, isRef } from 'vue'
import {
  FakeHTMLElement,
  FakeResizeObserver,
  fail,
  mountPluginPanel,
  ok,
  plugin,
  snapshotOf,
  unmountLeftover,
  type PluginPanelHarness,
} from './support/plugin-panel-harness.mts'
import { t, tPlural } from '../src/i18n.ts'
import { permissionHint, permissionLabel } from '../src/utils/plugin-permission-copy.ts'
import { resourceBoundText, resourceInputValue } from '../src/utils/plugin-resource-limits.ts'
import type { TranslationKey } from '#shared/i18n.ts'
import type { PluginCatalogPanelItem } from '#shared/types/plugin-catalog.ts'
import type { PluginErrorCode } from '#shared/types/plugin-errors.ts'

afterEach(() => unmountLeftover())

const SECRET = 'sk-test-0123456789'

function toastTexts(harness: PluginPanelHarness): string {
  return JSON.stringify(harness.controller.shell.toasts.value)
}

function frameElements(harness: PluginPanelHarness) {
  const scroll = new FakeHTMLElement('settings-content')
  scroll.scrollTop = 240
  const frame = new FakeHTMLElement('frame', { left: 10, top: 20, width: 400, height: 500 }, scroll)
  const content = new FakeHTMLElement('content', { left: 12, top: 60, width: 396, height: 450 })
  harness.controller.panelView.panelViewFrame.value = frame as unknown as HTMLElement
  harness.controller.panelView.panelViewContent.value = content as unknown as HTMLElement
  return { scroll, frame, content }
}

async function openDetailWithSettings(harness: PluginPanelHarness, pluginId = 'alpha'): Promise<void> {
  harness.controller.detail.openPluginDetail(pluginId, 'settings')
  await harness.flush()
}

const EXPECTED_API: Record<string, Record<string, string>> = {
  shell: {
    busy: 'ref', dismissToast: 'function', displayFingerprint: 'function', isBusy: 'function', loading: 'ref', localizedError: 'function', pluginBusy: 'function', refreshPanel: 'function', runToastAction: 'function', setStatus: 'function', snapshot: 'ref', toasts: 'ref',
  },
  list: {
    enabledGlobally: 'ref', filteredPlugins: 'ref', hidePluginIcon: 'function', installedFilter: 'ref', installedSearch: 'ref', pluginIconUrl: 'function', pluginName: 'function', pluginStatusLabel: 'function', pluginStatusTone: 'function', plugins: 'ref', selectedPlugin: 'ref', selectedPluginId: 'ref',
  },
  detail: {
    closePluginDetail: 'function', commandTitle: 'function', confirmReport: 'function', detailPlugin: 'ref', detailSection: 'ref', eventSourceStatuses: 'ref', invokePluginCommand: 'function', invokingCommandId: 'ref', liveBadges: 'ref', openPluginDetail: 'function', pendingReportPluginId: 'ref', petOptions: 'ref', requestReport: 'function',
  },
  install: {
    confirmInstall: 'function', confirmRemove: 'function', installAcknowledgements: 'ref', keepData: 'ref', pendingPermissionSections: 'ref', pendingPlan: 'ref', pendingPluginName: 'ref', pendingRemove: 'ref', planKindLabel: 'function', requestRemove: 'function', selectArchive: 'function', selectDeveloperFolder: 'function',
  },
  catalog: {
    catalogCheckComplete: 'ref', catalogError: 'ref', catalogItemFor: 'function', catalogItems: 'ref', catalogLoadedAt: 'ref', catalogSearch: 'ref', catalogUrlDraft: 'ref', dailyUpdateCheck: 'ref', ensureCatalogLoaded: 'function', filteredCatalogItems: 'ref', installCatalogPlugin: 'function', loadPluginCatalog: 'function', onlineCatalogEnabled: 'ref', restoreCatalogUrl: 'function', saveCatalogUrl: 'function', updateAllCatalogPlugins: 'function',
  },
  settings: {
    confirmDiscardSettings: 'function', confirmSecretConsent: 'function', pendingLeave: 'ref', pendingSecretConsentKey: 'ref', pendingSecretRemoveKey: 'ref', pluginSettings: 'ref', removePluginSecret: 'function', resetSettingsDraft: 'function', resetSettingsToDefaults: 'function', savePluginSecret: 'function', savePluginSettings: 'function', secretDrafts: 'ref', settingTitle: 'function', settingValue: 'function', settingsDirty: 'ref', settingsDraft: 'ref', settingsErrors: 'ref', updateSetting: 'function',
  },
  panelView: {
    closePluginPanelView: 'function', openPluginDetailFromPanel: 'function', openPluginPanelView: 'function', panelViewContent: 'ref', panelViewError: 'ref', panelViewFrame: 'ref', panelViewMaximized: 'ref', panelViewOpenToken: 'ref', panelViewPlugin: 'ref', reloadPluginPanelView: 'function', togglePluginPanelViewMaximized: 'function',
  },
  diagnostics: {
    diagnosticCodeLabel: 'function', diagnosticTechnical: 'function', diagnosticTime: 'function', diagnostics: 'ref', logs: 'ref', refreshDiagnostics: 'function',
  },
  notifications: {
    clearNotifications: 'function', markAllNotificationsRead: 'function', markNotificationRead: 'function', notificationSource: 'function', notifications: 'ref', openNotificationLink: 'function', visibleNotifications: 'ref',
  },
  preferences: {
    resourceFields: 'array', revokeGrantedHost: 'function', updateGlobalPreferences: 'function', updatePluginPreference: 'function', updateResourceLimit: 'function',
  },
}

function kindOf(value: unknown): string {
  return isRef(value) ? 'ref' : typeof value === 'function' ? 'function' : value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
}

test('the controller exposes exactly the same members with the same kinds', async () => {
  const harness = await mountPluginPanel()
  const controller = harness.controller as unknown as Record<string, Record<string, unknown>>
  assert.deepEqual(Object.keys(controller).sort(), Object.keys(EXPECTED_API).sort())
  for (const [group, members] of Object.entries(EXPECTED_API)) {
    const kinds = Object.fromEntries(Object.entries(controller[group]).map(([key, value]) => [key, kindOf(value)]))
    assert.deepEqual(kinds, members, group)
  }
  assert.deepEqual(harness.controller.preferences.resourceFields.map(field => field.key), [
    'maxEnabledPlugins', 'memoryMbPerPlugin', 'netMaxResponseBytes', 'netTimeoutSeconds',
    'netRequestsPerMinute', 'storageBytesPerPlugin', 'globalFeedPer10Min', 'scheduleMinIntervalSeconds',
  ])
})

test('mounting loads the panel once and subscribes; unmounting removes every listener', async () => {
  const harness = await mountPluginPanel()
  assert.equal(harness.callsOf('getPluginPanelSnapshot').length, 1)
  assert.equal(harness.callsOf('listPluginNotifications').length, 1)
  assert.equal(harness.callsOf('loadPets').length, 1)
  assert.equal(harness.liveSubscriptions(), 4)
  assert.deepEqual(
    harness.calls.filter(call => call.name.startsWith('on')).map(call => call.name).sort(),
    ['onPluginBadgesChanged', 'onPluginEventSourceChanged', 'onPluginNotificationsChanged', 'onPluginPanelViewClosed'],
  )
  assert.equal(harness.window.count('keydown'), 1)
  assert.equal(harness.controller.shell.loading.value, false)
  harness.unmount()
  assert.equal(harness.liveSubscriptions(), 0)
  assert.equal(harness.window.count('keydown'), 0)
})

test('unmounting with an open panel view closes it and stops watching its bounds', async () => {
  const harness = await mountPluginPanel({ api: { openPluginPanelView: () => Promise.resolve(ok({ openToken: 42 })) } })
  frameElements(harness)
  await harness.controller.panelView.openPluginPanelView('alpha')
  await harness.flush()
  assert.equal(harness.controller.panelView.panelViewOpenToken.value, 42)
  assert.equal(harness.window.count('resize'), 1)
  assert.equal(harness.window.count('scroll'), 1)
  const observer = FakeResizeObserver.instances.at(-1)
  assert.ok(observer && !observer.disconnected)
  harness.unmount()
  assert.deepEqual(harness.callsOf('closePluginPanelView').map(call => call.args), [[42]])
  assert.equal(observer.disconnected, true)
  assert.equal(harness.window.count('resize'), 0)
  assert.equal(harness.window.count('scroll'), 0)
})

test('pushed badge, event-source and notification changes update the panel', async () => {
  let notifications: unknown[] = []
  const harness = await mountPluginPanel({ api: { listPluginNotifications: () => Promise.resolve(ok(notifications)) } })
  harness.emit('onPluginBadgesChanged', [{ pluginId: 'alpha', text: '3' }])
  harness.emit('onPluginEventSourceChanged', [{ pluginId: 'alpha', state: 'working' }])
  assert.deepEqual(harness.controller.detail.liveBadges.value, [{ pluginId: 'alpha', text: '3' }])
  assert.deepEqual(harness.controller.detail.eventSourceStatuses.value, [{ pluginId: 'alpha', state: 'working' }])
  notifications = [notification('n1', 'alpha')]
  harness.emit('onPluginNotificationsChanged')
  await harness.flush()
  assert.deepEqual(harness.controller.notifications.notifications.value.map(record => record.item.id), ['n1'])
})

test('leaving a dirty settings form waits for confirmation, then discards the draft', async () => {
  const harness = await mountPluginPanel()
  const { controller } = harness
  await openDetailWithSettings(harness)
  assert.equal((controller.detail.detailPlugin.value?.id ?? ''), 'alpha')
  assert.deepEqual(harness.callsOf('getPluginSettings').map(call => call.args), [['alpha']])
  assert.deepEqual(controller.settings.settingsDraft.value, { city: 'Tainan', count: 2 })
  assert.equal(controller.settings.settingsDirty.value, false)

  controller.settings.updateSetting('city', 'string', 'Kaohsiung')
  assert.equal(controller.settings.settingsDirty.value, true)
  controller.detail.openPluginDetail('beta')
  assert.notEqual(controller.settings.pendingLeave.value, null)
  assert.equal((controller.detail.detailPlugin.value?.id ?? ''), 'alpha')
  assert.equal(controller.list.selectedPluginId.value, 'alpha')

  controller.settings.pendingLeave.value = null
  assert.equal((controller.detail.detailPlugin.value?.id ?? ''), 'alpha')
  assert.equal(controller.settings.settingsDraft.value.city, 'Kaohsiung')

  controller.detail.closePluginDetail()
  assert.notEqual(controller.settings.pendingLeave.value, null)
  controller.settings.confirmDiscardSettings()
  assert.equal(controller.settings.pendingLeave.value, null)
  assert.equal((controller.detail.detailPlugin.value?.id ?? ''), '')
  assert.equal(controller.settings.settingsDraft.value.city, 'Tainan')
})

test('switching plugins after confirming discard opens the other plugin and reloads its settings', async () => {
  const harness = await mountPluginPanel()
  const { controller } = harness
  await openDetailWithSettings(harness)
  controller.settings.secretDrafts.value = { token: SECRET }
  assert.equal(controller.settings.settingsDirty.value, true)
  controller.detail.openPluginDetail('beta', 'diagnostics')
  controller.settings.confirmDiscardSettings()
  await harness.flush()
  assert.equal((controller.detail.detailPlugin.value?.id ?? ''), 'beta')
  assert.equal(controller.detail.detailSection.value, 'diagnostics')
  assert.equal(controller.list.selectedPluginId.value, 'beta')
  assert.deepEqual(harness.callsOf('getPluginSettings').map(call => call.args), [['alpha'], ['beta']])
  assert.deepEqual(harness.callsOf('getPluginDiagnostics').map(call => call.args), [['alpha'], ['beta']])
  assert.deepEqual(controller.settings.secretDrafts.value, { token: '' })
})

test('changing section on the same plugin never asks, even with unsaved edits', async () => {
  const harness = await mountPluginPanel()
  const { controller } = harness
  await openDetailWithSettings(harness)
  controller.settings.updateSetting('count', 'number', '4')
  assert.equal(controller.settings.settingsDraft.value.count, 4)
  controller.detail.openPluginDetail('alpha', 'commands')
  assert.equal(controller.settings.pendingLeave.value, null)
  assert.equal(controller.detail.detailSection.value, 'commands')
  assert.equal(controller.settings.settingsDraft.value.count, 4)
  controller.detail.openPluginDetail('missing')
  assert.equal((controller.detail.detailPlugin.value?.id ?? ''), 'alpha')
})

test('saving validates first, then adopts the values the main process returns', async () => {
  const harness = await mountPluginPanel({
    api: { setPluginSettings: (_id: string, values: Record<string, unknown>) => Promise.resolve(ok({ ...values, city: 'Hsinchu' })) },
  })
  const { controller } = harness
  await openDetailWithSettings(harness)
  controller.settings.updateSetting('count', 'number', '9')
  await controller.settings.savePluginSettings()
  assert.equal(controller.settings.settingsErrors.value.count, 'range')
  assert.equal(harness.callsOf('setPluginSettings').length, 0)
  controller.settings.updateSetting('count', 'number', '3')
  assert.equal(controller.settings.settingsErrors.value.count, undefined)
  await controller.settings.savePluginSettings()
  assert.deepEqual(harness.callsOf('setPluginSettings').map(call => call.args), [['alpha', { city: 'Tainan', count: 3 }]])
  assert.deepEqual(controller.settings.settingsDraft.value, { city: 'Hsinchu', count: 3 })
  assert.deepEqual(controller.settings.pluginSettings.value?.values, { city: 'Hsinchu', count: 3 })
  assert.equal(controller.settings.settingsDirty.value, false)
  assert.equal(controller.shell.pluginBusy('alpha'), false)
  assert.ok(controller.shell.toasts.value.some(toast => toast.text === t('pluginSettingsSaved')))
  controller.settings.resetSettingsToDefaults()
  assert.deepEqual(controller.settings.settingsDraft.value, { city: 'Taipei', count: 1 })
})

test('a first secret save asks for consent and sends nothing until it is accepted', async () => {
  let consented = false
  const harness = await mountPluginPanel({
    api: {
      getPluginSecretConsent: () => Promise.resolve(ok(consented)),
      acceptPluginSecretConsent: () => { consented = true; return Promise.resolve(ok(true)) },
      setPluginSecret: () => Promise.resolve(ok({ configured: true })),
    },
  })
  const { controller } = harness
  await openDetailWithSettings(harness)
  controller.settings.secretDrafts.value = { token: SECRET }
  await controller.settings.savePluginSecret('token')
  assert.equal(controller.settings.pendingSecretConsentKey.value, 'token')
  assert.equal(harness.callsOf('setPluginSecret').length, 0)

  await controller.settings.confirmSecretConsent()
  assert.equal(controller.settings.pendingSecretConsentKey.value, '')
  assert.equal(harness.callsOf('acceptPluginSecretConsent').length, 1)
  assert.deepEqual(harness.callsOf('setPluginSecret').map(call => call.args), [['alpha', 'token', SECRET]])
  assert.deepEqual(controller.settings.secretDrafts.value, { token: '' })
  assert.equal(controller.settings.pluginSettings.value?.secrets.token, true)
  assert.ok(controller.shell.toasts.value.some(toast => toast.text === t('pluginSecretSaved')))
  assert.ok(!toastTexts(harness).includes(SECRET))
})

test('a failed consent keeps the request pending and never sends the secret', async () => {
  const harness = await mountPluginPanel({
    api: {
      getPluginSecretConsent: () => Promise.resolve(ok(false)),
      acceptPluginSecretConsent: () => Promise.resolve(fail('plugin_service_unavailable')),
      setPluginSecret: () => Promise.resolve(ok({ configured: true })),
    },
  })
  const { controller } = harness
  await openDetailWithSettings(harness)
  controller.settings.secretDrafts.value = { token: SECRET }
  await controller.settings.savePluginSecret('token')
  await controller.settings.confirmSecretConsent()
  assert.equal(controller.settings.pendingSecretConsentKey.value, 'token')
  assert.equal(harness.callsOf('setPluginSecret').length, 0)
  assert.ok(controller.shell.toasts.value.some(toast => toast.tone === 'error' && toast.text === t('pluginServiceUnavailable')))
  assert.ok(!toastTexts(harness).includes(SECRET))
  controller.settings.pendingSecretConsentKey.value = ''
  await controller.settings.confirmSecretConsent()
  assert.equal(harness.callsOf('acceptPluginSecretConsent').length, 1)
})

test('with consent already given the secret is saved directly, and a save error never echoes it', async () => {
  const harness = await mountPluginPanel({
    api: {
      getPluginSecretConsent: () => Promise.resolve(ok(true)),
      setPluginSecret: () => Promise.resolve(fail('secret_unavailable')),
    },
  })
  const { controller } = harness
  await openDetailWithSettings(harness)
  controller.settings.secretDrafts.value = { token: SECRET }
  await controller.settings.savePluginSecret('token')
  assert.equal(controller.settings.pendingSecretConsentKey.value, '')
  assert.deepEqual(harness.callsOf('setPluginSecret').map(call => call.args), [['alpha', 'token', SECRET]])
  assert.equal(controller.settings.secretDrafts.value.token, SECRET)
  const error = controller.shell.toasts.value.find(toast => toast.tone === 'error')
  assert.equal(error?.text, t('pluginSecretUnavailable'))
  assert.equal(error?.detail, 'secret_unavailable')
  assert.ok(!toastTexts(harness).includes(SECRET))
})

test('an empty secret save skips the consent check; removing a secret clears it after confirmation', async () => {
  const harness = await mountPluginPanel({
    api: { setPluginSecret: () => Promise.resolve(ok({ configured: false })) },
  })
  const { controller } = harness
  await openDetailWithSettings(harness)
  await controller.settings.savePluginSecret('token')
  assert.equal(harness.callsOf('getPluginSecretConsent').length, 0)
  controller.settings.pendingSecretRemoveKey.value = 'token'
  await controller.settings.removePluginSecret('token')
  assert.equal(controller.settings.pendingSecretRemoveKey.value, '')
  assert.deepEqual(harness.callsOf('setPluginSecret').map(call => call.args), [['alpha', 'token', ''], ['alpha', 'token', '']])
  assert.equal(controller.settings.pluginSettings.value?.secrets.token, false)
  assert.ok(controller.shell.toasts.value.some(toast => toast.text === t('plugins.secretRemoved')))
})

test('a busy plugin scope drops a second save instead of sending it twice', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof ok<Record<string, string | number>>>>()
  const harness = await mountPluginPanel({ api: { setPluginSettings: () => pending.promise } })
  const { controller } = harness
  await openDetailWithSettings(harness)
  const first = controller.settings.savePluginSettings()
  assert.equal(controller.shell.pluginBusy('alpha'), true)
  assert.equal(controller.shell.busy.value, false)
  await controller.settings.savePluginSettings()
  assert.equal(harness.callsOf('setPluginSettings').length, 1)
  pending.resolve(ok({ city: 'Tainan', count: 2 }))
  await first
  assert.equal(controller.shell.pluginBusy('alpha'), false)
})

test('a stale panel-view open result is closed instead of replacing the newer panel', async () => {
  const opens = new Map<string, PromiseWithResolvers<ReturnType<typeof ok<{ openToken: number }>>>>()
  const harness = await mountPluginPanel({
    api: {
      openPluginPanelView: (pluginId: string) => {
        const pending = Promise.withResolvers<ReturnType<typeof ok<{ openToken: number }>>>()
        opens.set(pluginId, pending)
        return pending.promise
      },
    },
  })
  const { controller } = harness
  frameElements(harness)
  const first = controller.panelView.openPluginPanelView('alpha')
  await harness.flush()
  const second = controller.panelView.openPluginPanelView('beta')
  await harness.flush()
  opens.get('beta')?.resolve(ok({ openToken: 8 }))
  await second
  opens.get('alpha')?.resolve(ok({ openToken: 7 }))
  await first
  assert.equal((controller.panelView.panelViewPlugin.value?.id ?? ''), 'beta')
  assert.equal(controller.panelView.panelViewOpenToken.value, 8)
  assert.deepEqual(harness.callsOf('closePluginPanelView').map(call => call.args), [[7]])
})

test('a close event for an older panel token is ignored', async () => {
  const harness = await mountPluginPanel({ api: { openPluginPanelView: () => Promise.resolve(ok({ openToken: 5 })) } })
  const { controller } = harness
  frameElements(harness)
  await controller.panelView.openPluginPanelView('alpha')
  harness.emit('onPluginPanelViewClosed', { pluginId: 'alpha', openToken: 4, reason: 'renderer_crashed' })
  assert.equal(controller.panelView.panelViewOpenToken.value, 5)
  assert.equal(controller.panelView.panelViewError.value, '')
  harness.emit('onPluginPanelViewClosed', { pluginId: 'alpha', openToken: 5, reason: 'renderer_crashed' })
  assert.equal(controller.panelView.panelViewOpenToken.value, 0)
  assert.equal((controller.panelView.panelViewPlugin.value?.id ?? ''), 'alpha')
  assert.equal(controller.panelView.panelViewError.value, 'panel_crashed')
})

test('an older settings response cannot overwrite the plugin that is now selected', async () => {
  const loads = new Map<string, PromiseWithResolvers<unknown>>()
  const harness = await mountPluginPanel({
    api: {
      getPluginSettings: (pluginId: string) => {
        const pending = Promise.withResolvers<unknown>()
        loads.set(pluginId, pending)
        return pending.promise
      },
    },
  })
  const { controller } = harness
  controller.detail.openPluginDetail('alpha', 'settings')
  await harness.flush()
  controller.detail.openPluginDetail('beta', 'settings')
  await harness.flush()
  loads.get('beta')?.resolve(ok({ values: { city: 'Beta City', count: 3 }, secrets: { token: true } }))
  await harness.flush()
  loads.get('alpha')?.resolve(ok({ values: { city: 'Alpha City', count: 1 }, secrets: { token: false } }))
  await harness.flush()
  assert.equal(controller.list.selectedPluginId.value, 'beta')
  assert.deepEqual(controller.settings.settingsDraft.value, { city: 'Beta City', count: 3 })
  assert.deepEqual(controller.settings.pluginSettings.value?.secrets, { token: true })
})

test('an older diagnostics response cannot overwrite the plugin that is now selected', async () => {
  const loads = new Map<string, PromiseWithResolvers<unknown>>()
  const harness = await mountPluginPanel({
    api: {
      getPluginDiagnostics: (pluginId: string) => {
        const pending = Promise.withResolvers<unknown>()
        loads.set(pluginId, pending)
        return pending.promise
      },
    },
  })
  const { controller } = harness
  controller.detail.openPluginDetail('alpha', 'diagnostics')
  await harness.flush()
  controller.detail.openPluginDetail('beta', 'diagnostics')
  await harness.flush()
  loads.get('beta')?.resolve(ok({ logs: [{ at: 2, level: 'info', message: 'beta' }], diagnostics: [] }))
  await harness.flush()
  loads.get('alpha')?.resolve(ok({ logs: [{ at: 1, level: 'info', message: 'alpha' }], diagnostics: [] }))
  await harness.flush()
  assert.deepEqual(controller.diagnostics.logs.value.map(entry => entry.message), ['beta'])
})

test('a refresh requested while one is in flight runs once more, silently, at the end', async () => {
  const snapshots: Array<PromiseWithResolvers<unknown>> = []
  const harness = await mountPluginPanel({
    api: {
      getPluginPanelSnapshot: () => {
        const pending = Promise.withResolvers<unknown>()
        snapshots.push(pending)
        return pending.promise
      },
    },
  })
  const { controller } = harness
  assert.equal(controller.shell.loading.value, true)
  void controller.shell.refreshPanel()
  void controller.shell.refreshPanel()
  assert.equal(snapshots.length, 1)
  snapshots[0].resolve(ok(snapshotOf([plugin('alpha')])))
  await harness.flush()
  assert.equal(snapshots.length, 2)
  assert.equal(controller.shell.loading.value, false)
  snapshots[1].resolve(ok(snapshotOf([plugin('alpha'), plugin('gamma')])))
  await harness.flush()
  assert.deepEqual(controller.list.plugins.value.map(item => item.id), ['alpha', 'gamma'])
  assert.equal(snapshots.length, 2)
})

test('a refresh that drops the open detail plugin closes the detail view', async () => {
  let current = snapshotOf([plugin('alpha'), plugin('beta')])
  const harness = await mountPluginPanel({ api: { getPluginPanelSnapshot: () => Promise.resolve(ok(structuredClone(current))) } })
  const { controller } = harness
  await openDetailWithSettings(harness, 'beta')
  current = snapshotOf([plugin('alpha')])
  await controller.shell.refreshPanel()
  assert.equal((controller.detail.detailPlugin.value?.id ?? ''), '')
  assert.equal(controller.list.selectedPluginId.value, '')
})

test('a removal that took effect but reported a cleanup error still leaves the list and closes the dialog', async () => {
  let current = snapshotOf([plugin('alpha'), plugin('beta')])
  const harness = await mountPluginPanel({
    api: {
      getPluginPanelSnapshot: () => Promise.resolve(ok(structuredClone(current))),
      removeInstalledPlugin: () => {
        current = snapshotOf([plugin('beta')])
        return Promise.resolve({ ok: false, error: 'plugin_action_failed' })
      },
    },
  })
  const { list, install, shell } = harness.controller
  install.requestRemove(plugin('alpha'))
  await install.confirmRemove()
  await harness.flush()
  assert.deepEqual(list.plugins.value.map(item => item.id), ['beta'])
  assert.equal(install.pendingRemove.value, null)
  assert.equal(shell.toasts.value.at(-1)?.tone, 'error')
})

test('opening sends the frame bounds, watches them, and closing restores focus', async () => {
  const harness = await mountPluginPanel({ api: { openPluginPanelView: () => Promise.resolve(ok({ openToken: 11 })) } })
  const { controller } = harness
  const trigger = new FakeHTMLElement('open-button')
  harness.document.activeElement = trigger
  frameElements(harness)
  await controller.panelView.openPluginPanelView('alpha')
  await harness.flush()
  assert.equal(controller.list.selectedPluginId.value, 'alpha')
  assert.equal(controller.panelView.panelViewPlugin.value?.id, 'alpha')
  assert.deepEqual(harness.callsOf('openPluginPanelView').map(call => call.args), [[
    'alpha', { x: 10, y: 20, width: 400, height: 500 }, { x: 12, y: 60, width: 396, height: 450 },
  ]])
  assert.ok(harness.callsOf('setPluginPanelViewBounds').length >= 1)
  assert.deepEqual(harness.callsOf('setPluginPanelViewBounds').at(-1)?.args, [
    11, { x: 10, y: 20, width: 400, height: 500 }, { x: 12, y: 60, width: 396, height: 450 }, { width: 460, height: 720 },
  ])
  const observer = FakeResizeObserver.instances.at(-1)
  assert.equal(observer?.observed.length, 2)

  harness.document.activeElement = null
  controller.panelView.closePluginPanelView()
  await harness.flush()
  assert.equal((controller.panelView.panelViewPlugin.value?.id ?? ''), '')
  assert.equal(controller.panelView.panelViewOpenToken.value, 0)
  assert.deepEqual(harness.callsOf('closePluginPanelView').map(call => call.args), [[11]])
  assert.equal(trigger.focusCount, 1)
  assert.equal(observer?.disconnected, true)
  assert.equal(harness.window.count('resize'), 0)
})

test('opening a disabled or missing panel reports an error and opens nothing', async () => {
  const harness = await mountPluginPanel({ snapshot: snapshotOf([plugin('alpha', { enabled: false }), plugin('beta', { panelView: false })]) })
  const { controller } = harness
  await controller.panelView.openPluginPanelView('alpha')
  await controller.panelView.openPluginPanelView('beta')
  assert.equal(harness.callsOf('openPluginPanelView').length, 0)
  assert.equal((controller.panelView.panelViewPlugin.value?.id ?? ''), '')
  assert.ok(controller.shell.toasts.value.some(toast => toast.text === t('pluginPanelUnavailable')))
})

test('a frame with no size reports panel_unavailable instead of opening', async () => {
  const harness = await mountPluginPanel()
  const { controller } = harness
  await controller.panelView.openPluginPanelView('alpha')
  assert.equal((controller.panelView.panelViewPlugin.value?.id ?? ''), '')
  assert.equal(harness.callsOf('openPluginPanelView').length, 0)
  assert.ok(controller.shell.toasts.value.some(toast => toast.text === t('pluginPanelViewUnavailable')))
})

test('a failed open keeps the frame with the error so the user can reload or go back', async () => {
  const harness = await mountPluginPanel({ api: { openPluginPanelView: () => Promise.resolve(fail('panel_load_failed')) } })
  const { controller } = harness
  frameElements(harness)
  await controller.panelView.openPluginPanelView('alpha')
  assert.equal((controller.panelView.panelViewPlugin.value?.id ?? ''), 'alpha')
  assert.equal(controller.panelView.panelViewError.value, 'panel_load_failed')
  controller.panelView.reloadPluginPanelView()
  await harness.flush()
  assert.equal(harness.callsOf('openPluginPanelView').length, 2)
})

test('Escape restores a maximized panel first, then closes it, but yields to an open dialog', async () => {
  const harness = await mountPluginPanel({ api: { openPluginPanelView: () => Promise.resolve(ok({ openToken: 3 })) } })
  const { controller } = harness
  const { scroll } = frameElements(harness)
  await controller.panelView.openPluginPanelView('alpha')
  await harness.flush()
  controller.panelView.togglePluginPanelViewMaximized()
  assert.equal(controller.panelView.panelViewMaximized.value, true)
  assert.deepEqual(harness.callsOf('resizePanel').map(call => call.args), [[{ height: 932, width: 1500 }]])
  scroll.scrollTop = 0

  const escape = () => {
    const event = { key: 'Escape', defaultPrevented: false, prevented: false, stopped: false,
      preventDefault() { this.prevented = true }, stopPropagation() { this.stopped = true } }
    harness.window.dispatch('keydown', event)
    return event
  }
  harness.document.modalOpen = true
  assert.equal(escape().prevented, false)
  assert.equal(controller.panelView.panelViewMaximized.value, true)
  harness.document.modalOpen = false

  assert.equal(escape().prevented, true)
  await harness.flush()
  assert.equal(controller.panelView.panelViewMaximized.value, false)
  assert.deepEqual(harness.callsOf('resizePanel').at(-1)?.args, [{ release: true }])
  assert.equal(scroll.scrollTop, 240)
  assert.equal((controller.panelView.panelViewPlugin.value?.id ?? ''), 'alpha')

  assert.equal(escape().prevented, true)
  await harness.flush()
  assert.equal((controller.panelView.panelViewPlugin.value?.id ?? ''), '')
  assert.deepEqual(harness.callsOf('closePluginPanelView').map(call => call.args), [[3]])
})

async function openMaximized(api: Record<string, () => unknown> = {}) {
  const harness = await mountPluginPanel({ api: { openPluginPanelView: () => Promise.resolve(ok({ openToken: 4 })), ...api } })
  frameElements(harness)
  const view = harness.controller.panelView
  await view.openPluginPanelView('alpha')
  await harness.flush()
  view.togglePluginPanelViewMaximized()
  assert.equal(view.panelViewMaximized.value, true)
  const releases = () => harness.callsOf('resizePanel').filter(call => (call.args[0] as { release?: boolean }).release).length
  return { harness, view, releases }
}

type Maximized = Awaited<ReturnType<typeof openMaximized>>

for (const [name, leave] of [
  ['toggling off', ({ view }) => view.togglePluginPanelViewMaximized()],
  ['closing', ({ view }) => view.closePluginPanelView()],
  ['reopening', ({ view }) => view.reloadPluginPanelView()],
  ['a crash of', ({ harness }) => harness.emit('onPluginPanelViewClosed', { pluginId: 'alpha', openToken: 4, reason: 'crashed' })],
  ['hiding', ({ harness }) => harness.emit('onPluginPanelViewClosed', { pluginId: 'alpha', openToken: 4, reason: 'hidden' })],
  ['unmounting', ({ harness }) => harness.unmount()],
] satisfies [string, (opened: Maximized) => void][]) {
  test(`${name} a maximized panel view restores it and releases the enlarged window`, async () => {
    const opened = await openMaximized()
    const { harness, view, releases } = opened
    leave(opened)
    await harness.flush()
    assert.equal(view.panelViewMaximized.value, false)
    assert.equal(releases(), 1)
  })
}

test('removing the plugin while its view is maximized releases the enlarged window', async () => {
  let plugins = [plugin('alpha'), plugin('beta')]
  const { harness, view, releases } = await openMaximized({ getPluginPanelSnapshot: () => Promise.resolve(ok(snapshotOf(plugins))) })
  plugins = [plugin('beta')]
  await harness.controller.shell.refreshPanel()
  await harness.flush()
  assert.equal(view.panelViewMaximized.value, false)
  assert.equal(releases(), 1)
})

test('a panel view maximized while another plugin is opening does not stay maximized', async () => {
  const { harness, view } = await openMaximized()
  view.togglePluginPanelViewMaximized()
  await harness.flush()
  const opening = view.openPluginPanelView('beta')
  view.togglePluginPanelViewMaximized()
  assert.equal(view.panelViewMaximized.value, true)
  await opening
  await harness.flush()
  assert.equal(view.panelViewMaximized.value, false)
})

test('a hidden close event clears the frame; selecting another plugin closes the panel', async () => {
  const harness = await mountPluginPanel({ api: { openPluginPanelView: () => Promise.resolve(ok({ openToken: 9 })) } })
  const { controller } = harness
  frameElements(harness)
  await controller.panelView.openPluginPanelView('alpha')
  harness.emit('onPluginPanelViewClosed', { pluginId: 'alpha', openToken: 9, reason: 'hidden' })
  assert.equal((controller.panelView.panelViewPlugin.value?.id ?? ''), '')
  assert.equal(harness.callsOf('closePluginPanelView').length, 0)

  await controller.panelView.openPluginPanelView('alpha')
  await harness.flush()
  controller.list.selectedPluginId.value = 'beta'
  await harness.flush()
  assert.equal((controller.panelView.panelViewPlugin.value?.id ?? ''), '')
  assert.deepEqual(harness.callsOf('closePluginPanelView').map(call => call.args), [[9]])
})

test('the panel frame link closes the panel and opens the plugin detail', async () => {
  const harness = await mountPluginPanel({ api: { openPluginPanelView: () => Promise.resolve(ok({ openToken: 6 })) } })
  const { controller } = harness
  frameElements(harness)
  await controller.panelView.openPluginPanelView('beta')
  controller.panelView.openPluginDetailFromPanel()
  assert.equal((controller.panelView.panelViewPlugin.value?.id ?? ''), '')
  assert.equal((controller.detail.detailPlugin.value?.id ?? ''), 'beta')
  assert.equal(controller.detail.detailSection.value, 'overview')
})

test('a panel request from props opens once per nonce and an empty request closes the panel', async () => {
  const harness = await mountPluginPanel({
    props: { requestedPluginId: 'alpha', requestNonce: 1001 },
    api: { openPluginPanelView: () => Promise.resolve(ok({ openToken: 21 })) },
  })
  assert.equal(harness.callsOf('openPluginPanelView').length, 0)
  frameElements(harness)
  harness.props.requestNonce = 1001
  await harness.flush()
  assert.equal(harness.callsOf('openPluginPanelView').length, 0)
  harness.props.requestNonce = 1002
  await harness.flush()
  assert.equal(harness.callsOf('openPluginPanelView').length, 1)
  assert.equal(harness.controller.panelView.panelViewOpenToken.value, 21)
  harness.props.requestedPluginId = undefined
  harness.props.requestNonce = 1003
  await harness.flush()
  assert.equal((harness.controller.panelView.panelViewPlugin.value?.id ?? ''), '')
})

function notification(id: string, pluginId: string, read = false) {
  return {
    item: {
      id, pluginId, pluginName: { 'zh-TW': pluginId, 'en-US': pluginId }, title: id, body: '',
      priority: 'normal' as const, createdAt: 1, expiresAt: 2,
    },
    read,
  }
}

test('clearing notifications hides them, can be undone, and commits after five seconds', async () => {
  let records = [notification('n1', 'alpha'), notification('n2', 'beta')]
  const harness = await mountPluginPanel({
    api: {
      listPluginNotifications: () => Promise.resolve(ok(records)),
      clearPluginNotifications: () => { records = []; return Promise.resolve(ok(true)) },
    },
  })
  const { controller } = harness
  await controller.notifications.clearNotifications('alpha')
  assert.deepEqual(controller.notifications.visibleNotifications.value.map(record => record.item.id), ['n2'])
  const undo = controller.shell.toasts.value.find(toast => toast.action)
  assert.ok(undo)
  controller.shell.runToastAction(undo.id)
  assert.equal(controller.notifications.visibleNotifications.value.length, 2)
  harness.tick(6000)
  await harness.flush()
  assert.equal(harness.callsOf('clearPluginNotifications').length, 0)

  await controller.notifications.clearNotifications()
  assert.equal(controller.notifications.visibleNotifications.value.length, 0)
  harness.tick(5000)
  await harness.flush()
  assert.deepEqual(harness.callsOf('clearPluginNotifications').map(call => call.args), [[undefined]])
  assert.equal(controller.notifications.notifications.value.length, 0)
})

test('a pending clear is committed when the panel unmounts and leaves no timer behind', async () => {
  const harness = await mountPluginPanel({
    api: {
      listPluginNotifications: () => Promise.resolve(ok([notification('n1', 'alpha')])),
      clearPluginNotifications: () => Promise.resolve(ok(true)),
    },
  })
  await harness.controller.notifications.clearNotifications()
  assert.ok(harness.liveTimers() > 0)
  harness.unmount()
  assert.equal(harness.callsOf('clearPluginNotifications').length, 1)
  assert.equal(harness.liveTimers(), 0)
})

test('clearing a second plugin withdraws the first undo toast, and a stale undo cannot cancel the newer clear', async () => {
  let records = [notification('n1', 'alpha'), notification('n2', 'beta')]
  const harness = await mountPluginPanel({
    api: {
      listPluginNotifications: () => Promise.resolve(ok(records)),
      clearPluginNotifications: pluginId => { records = records.filter(record => record.item.pluginId !== pluginId); return Promise.resolve(ok(true)) },
    },
  })
  const { controller } = harness
  await controller.notifications.clearNotifications('alpha')
  const first = controller.shell.toasts.value.find(toast => toast.action)
  assert.ok(first?.action)
  records = [...records, notification('n3', 'beta')]
  harness.emit('onPluginNotificationsChanged')
  await harness.flush()
  await controller.notifications.clearNotifications('beta')
  const undos = controller.shell.toasts.value.filter(toast => toast.action)
  assert.equal(undos.length, 1)
  assert.notEqual(undos[0].id, first.id)
  first.action.run()
  assert.equal(controller.notifications.visibleNotifications.value.length, 0)
  harness.tick(5000)
  await harness.flush()
  assert.deepEqual(harness.callsOf('clearPluginNotifications').map(call => call.args), [['alpha'], ['beta']])
})

test('a failing mark-all-read reports an error instead of rejecting', async () => {
  const harness = await mountPluginPanel({
    api: {
      listPluginNotifications: () => Promise.resolve(ok([notification('n1', 'alpha')])),
      markAllPluginNotificationsRead: () => Promise.reject(new Error('boom')),
    },
  })
  await harness.controller.notifications.markAllNotificationsRead()
  assert.ok(harness.controller.shell.toasts.value.some(toast => toast.tone === 'error'))
})

test('mark-all-read sends one request only when something is unread', async () => {
  let records = [notification('n1', 'alpha', true), notification('n2', 'beta')]
  const harness = await mountPluginPanel({
    api: {
      listPluginNotifications: () => Promise.resolve(ok(records)),
      markAllPluginNotificationsRead: () => { records = records.map(record => ({ ...record, read: true })); return Promise.resolve(ok(true)) },
    },
  })
  const { controller } = harness
  await controller.notifications.markAllNotificationsRead('alpha')
  assert.equal(harness.callsOf('markAllPluginNotificationsRead').length, 0)
  await controller.notifications.markAllNotificationsRead()
  assert.deepEqual(harness.callsOf('markAllPluginNotificationsRead').map(call => call.args), [[undefined]])
  assert.ok(controller.notifications.notifications.value.every(record => record.read))
  assert.equal(controller.notifications.notificationSource(records[0]), '插件 alpha')
})

test('the installed list puts plugins that need attention first and filters by state and text', async () => {
  const crashed = { ...plugin('crashy'), status: 'disabled_crashed' as const }
  const harness = await mountPluginPanel({ snapshot: snapshotOf([plugin('alpha'), plugin('beta', { enabled: false }), crashed]) })
  const { controller } = harness
  assert.deepEqual(controller.list.filteredPlugins.value.map(item => item.id), ['crashy', 'alpha', 'beta'])
  controller.list.installedFilter.value = 'enabled'
  assert.deepEqual(controller.list.filteredPlugins.value.map(item => item.id), ['crashy', 'alpha'])
  controller.list.installedFilter.value = 'issues'
  assert.deepEqual(controller.list.filteredPlugins.value.map(item => item.id), ['crashy'])
  controller.list.installedFilter.value = 'updates'
  assert.deepEqual(controller.list.filteredPlugins.value.map(item => item.id), [])
  controller.catalog.catalogItems.value = [catalogItem('beta', true), catalogItem('alpha', false)]
  assert.deepEqual(controller.list.filteredPlugins.value.map(item => item.id), ['beta'])
  assert.equal(controller.catalog.catalogItemFor('alpha'), controller.catalog.catalogItems.value[1])
  assert.equal(controller.catalog.catalogItemFor('zzz'), undefined)
  controller.list.installedFilter.value = 'all'
  controller.list.installedSearch.value = ' BETA '
  assert.deepEqual(controller.list.filteredPlugins.value.map(item => item.id), ['beta'])
  assert.equal(controller.list.pluginStatusLabel(crashed), t('pluginStatusCrashed'))
  assert.equal(controller.list.pluginStatusTone(controller.list.plugins.value[1]), 'neutral')
})

// 複數標籤只存在 `.one`/`.other` 後綴鍵，基底名稱不是 TranslationKey，因此獨立成一個型別。
function catalogItem(id: string, updateAvailable: boolean): PluginCatalogPanelItem {
  const name = { 'zh-TW': id, 'en-US': id }
  const latestVersion = { version: '1.0.0', apiVersion: '1', url: `https://example.com/${id}.zip`, sha256: '0'.repeat(64), size: 1, publishedAt: '2026-01-01T00:00:00Z' }
  return {
    plugin: { id, name, description: name, author: 'Test', versions: [latestVersion] },
    latestVersion,
    installedVersion: null,
    updateAvailable,
    catalogOlder: false,
    signingKeyChange: 'unknown',
  }
}

const PLURAL_LABEL_KEYS = ['pluginPermissionSkins', 'pluginPermissionPanelThemes'] as const
type PluralLabelKey = typeof PLURAL_LABEL_KEYS[number]

function isPluralLabelKey(key: TranslationKey | PluralLabelKey): key is PluralLabelKey {
  return (PLURAL_LABEL_KEYS as readonly string[]).includes(key)
}

const PERMISSION_COPY: Array<[string, TranslationKey | PluralLabelKey, Record<string, string> | undefined, TranslationKey]> = [
  ['network:api.example.com', 'pluginPermissionNetwork', { host: 'api.example.com' }, 'plugins.hintNetwork'],
  ['network:userGranted', 'plugins.permNetworkUserGranted', undefined, 'plugins.hintNetworkUserGranted'],
  ['links:docs.example.com', 'pluginPermissionLinks', { host: 'docs.example.com' }, 'plugins.hintLinks'],
  ['storage', 'pluginPermissionStorage', undefined, 'plugins.hintStorage'],
  ['storage:extra', 'pluginPermissionStorage', undefined, 'plugins.hintStorage'],
  ['agentStatus', 'pluginPermissionAgentStatus', undefined, 'plugins.hintAgentStatus'],
  ['localPorts:list', 'pluginPermissionLocalPortsList', undefined, 'plugins.hintLocalPortsList'],
  ['localPorts:openInBrowser', 'pluginPermissionLocalPortsOpen', undefined, 'plugins.hintLocalPortsOpen'],
  ['localPorts:terminate', 'pluginPermissionLocalPortsTerminate', undefined, 'plugins.hintLocalPortsTerminate'],
  ['schedule', 'pluginPermissionSchedule', undefined, 'plugins.hintSchedule'],
  ['secrets:token', 'pluginPermissionSecret', { name: 'token' }, 'plugins.hintSecrets'],
  ['contributes:feed', 'pluginPermissionFeed', undefined, 'plugins.hintFeed'],
  ['mystery:feed', 'pluginPermissionFeed', undefined, 'plugins.hintFeed'],
  ['contributes:reaction', 'pluginPermissionReaction', undefined, 'plugins.hintReaction'],
  ['contributes:panelView', 'pluginPermissionPanel', undefined, 'plugins.hintPanel'],
  ['contributes:commands', 'pluginPermissionCommands', undefined, 'plugins.hintCommands'],
  ['contributes:tray', 'pluginPermissionTray', undefined, 'plugins.hintTray'],
  ['contributes:badge', 'pluginPermissionBadge', undefined, 'plugins.hintBadge'],
  ['contributes:eventSource', 'pluginPermissionEventSource', undefined, 'plugins.hintEventSource'],
  ['contributes:skins:3', 'pluginPermissionSkins', { count: '3' }, 'plugins.hintSkins'],
  ['contributes:skins:x', 'pluginPermissionSkins', { count: 'x' }, 'plugins.hintSkins'],
  ['contributes:panelThemes:2', 'pluginPermissionPanelThemes', { count: '2' }, 'plugins.hintPanelThemes'],
  ['contributes:panelThemeFonts', 'pluginPermissionPanelThemeFonts', undefined, 'plugins.hintPanelThemeFonts'],
  ['contributes:settings', 'plugins.permUnknown', { unit: 'contributes:settings' }, 'plugins.hintUnknown'],
  ['contributes:constructor', 'plugins.permUnknown', { unit: 'contributes:constructor' }, 'plugins.hintUnknown'],
  ['contributes:toString', 'plugins.permUnknown', { unit: 'contributes:toString' }, 'plugins.hintUnknown'],
  ['mystery', 'plugins.permUnknown', { unit: 'mystery' }, 'plugins.hintUnknown'],
]

test('permission units map to the same label and hint copy', async () => {
  await mountPluginPanel()
  for (const [unit, labelKey, params, hintKey] of PERMISSION_COPY) {
    const expectedLabel = isPluralLabelKey(labelKey)
      ? tPlural(labelKey, Number(params?.count) || 0, params)
      : t(labelKey, params)
    assert.equal(permissionLabel(unit), expectedLabel, unit)
    assert.equal(permissionHint(unit), t(hintKey), unit)
  }
})

test('resource limits keep their units, ranges and kilobyte scaling', async () => {
  const harness = await mountPluginPanel()
  const { controller } = harness
  const expected: Record<string, [string, string, string, string]> = {
    maxEnabledPlugins: ['3,145,728', '1,536', '60', '2048'],
    memoryMbPerPlugin: ['3,145,728 MB', '1,536 MB', '60 MB', '2048'],
    netMaxResponseBytes: ['3 MB', '1.5 kB', '0.1 kB', '2'],
    netTimeoutSeconds: ['3,145,728 秒', '1,536 秒', '60 秒', '2048'],
    netRequestsPerMinute: ['3,145,728 次／分鐘', '1,536 次／分鐘', '60 次／分鐘', '2048'],
    storageBytesPerPlugin: ['3 MB', '1.5 kB', '0.1 kB', '2'],
    globalFeedPer10Min: ['3,145,728 次／10 分鐘', '1,536 次／10 分鐘', '60 次／10 分鐘', '2048'],
    scheduleMinIntervalSeconds: ['3,145,728 秒', '1,536 秒', '60 秒', '2048'],
  }
  for (const field of controller.preferences.resourceFields) {
    const key = field.key
    assert.deepEqual([
      resourceBoundText(key, 3 * 1024 * 1024), resourceBoundText(key, 1536),
      resourceBoundText(key, 60), resourceInputValue(key, 2048),
    ], expected[key], key)
  }
  controller.preferences.updateResourceLimit('storageBytesPerPlugin', '128')
  controller.preferences.updateResourceLimit('netTimeoutSeconds', '4')
  await harness.flush()
  assert.deepEqual(harness.callsOf('setPluginGlobalPreferences').map(call => call.args), [[{ resources: { storageBytesPerPlugin: 128 * 1024 } }]])
  assert.ok(controller.shell.toasts.value.some(toast => toast.text === t('pluginResourceRangeInvalid', { min: '5', max: '60' })))
})

test('error codes map to localized copy and unknown codes fall back', async () => {
  const harness = await mountPluginPanel({
    api: { selectPluginFolder: () => Promise.resolve({ ok: false, error: 'install_failed', diagnostic: 'author hint' }) },
  })
  const { controller } = harness
  assert.equal(controller.shell.localizedError('too_many_enabled'), t('pluginTooManyEnabled', { limit: '10' }))
  assert.equal(controller.shell.localizedError('secret_consent_required'), t('pluginSecretConsentRequired'))
  assert.equal(controller.shell.localizedError('something_else'), t('pluginActionFailed'))
  await controller.install.selectDeveloperFolder()
  const toast = controller.shell.toasts.value.at(-1)
  assert.equal(toast?.detail, 'install_failed: author hint')
  assert.equal(toast?.sticky, true)
})

test('error-code lookups ignore prototype names', async () => {
  const harness = await mountPluginPanel()
  assert.equal(harness.controller.shell.localizedError('constructor'), t('pluginActionFailed'))
  assert.equal(harness.controller.shell.localizedError('toString'), t('pluginActionFailed'))
  // 刻意餵入原型鏈上的名稱（不在 PluginErrorCode 裡），驗證標籤查表不會誤命中 Object.prototype 成員。
  const prototypeName = 'constructor' as unknown as PluginErrorCode
  assert.equal(harness.controller.diagnostics.diagnosticCodeLabel({ at: 1, code: prototypeName }), t('plugins.diagnosticRejectedHuman', { reason: t('plugins.reasonOther') }))
})

test('a settings save that finishes after switching plugins does not fill the new form', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof ok<Record<string, string | number>>>>()
  const harness = await mountPluginPanel({ api: { setPluginSettings: () => pending.promise } })
  const { controller } = harness
  await openDetailWithSettings(harness)
  const save = controller.settings.savePluginSettings()
  controller.detail.openPluginDetail('beta', 'settings')
  await harness.flush()
  pending.resolve(ok({ city: 'Alpha saved', count: 5 }))
  await save
  assert.equal(controller.list.selectedPluginId.value, 'beta')
  assert.deepEqual(controller.settings.settingsDraft.value, { city: 'Tainan', count: 2 })
  assert.deepEqual(controller.settings.pluginSettings.value?.values, { city: 'Tainan', count: 2 })
  assert.ok(controller.shell.toasts.value.some(toast => toast.text === t('pluginSettingsSaved')))
})

test('accepting consent after the draft was cleared does not send an empty value (which would remove the secret)', async () => {
  let consented = false
  const harness = await mountPluginPanel({
    api: {
      getPluginSecretConsent: () => Promise.resolve(ok(consented)),
      acceptPluginSecretConsent: () => { consented = true; return Promise.resolve(ok(true)) },
      setPluginSecret: () => Promise.resolve(ok({ configured: false })),
    },
  })
  const { controller } = harness
  await openDetailWithSettings(harness)
  controller.settings.secretDrafts.value = { token: SECRET }
  await controller.settings.savePluginSecret('token')
  assert.equal(controller.settings.pendingSecretConsentKey.value, 'token')
  controller.settings.resetSettingsDraft()
  await controller.settings.confirmSecretConsent()
  assert.equal(controller.settings.pendingSecretConsentKey.value, '')
  assert.equal(harness.callsOf('acceptPluginSecretConsent').length, 1)
  assert.equal(harness.callsOf('setPluginSecret').length, 0)
})

test('concurrent notification refreshes share one trailing request and keep the newest list', async () => {
  const lists: Array<PromiseWithResolvers<unknown>> = []
  const harness = await mountPluginPanel({
    api: {
      listPluginNotifications: () => {
        const pending = Promise.withResolvers<unknown>()
        lists.push(pending)
        return pending.promise
      },
      markPluginNotificationRead: () => Promise.resolve(ok(true)),
    },
  })
  const { controller } = harness
  assert.equal(lists.length, 1)
  harness.emit('onPluginNotificationsChanged')
  harness.emit('onPluginNotificationsChanged')
  const awaited = controller.notifications.markNotificationRead('old')
  await harness.flush()
  assert.equal(lists.length, 1)
  lists[0].resolve(ok([notification('old', 'alpha')]))
  await harness.flush()
  assert.equal(lists.length, 2)
  lists[1].resolve(ok([notification('new', 'alpha')]))
  await awaited
  assert.deepEqual(controller.notifications.notifications.value.map(record => record.item.id), ['new'])
  assert.equal(lists.length, 2)
})

// reactive 草稿無法通過 IPC 的 structured clone，送出的必須是純物件。
test('settings are sent to the main process as a plain, cloneable object', async () => {
  const harness = await mountPluginPanel({
    api: { setPluginSettings: (_id: string, values: Record<string, unknown>) => Promise.resolve(ok({ ...values })) },
  })
  await openDetailWithSettings(harness)
  harness.controller.settings.updateSetting('city', 'string', 'Keelung')
  await harness.controller.settings.savePluginSettings()
  const sent = harness.callsOf('setPluginSettings')[0]?.args[1]
  assert.equal(isProxy(sent), false)
  assert.deepEqual(structuredClone(sent), { city: 'Keelung', count: 2 })
})
