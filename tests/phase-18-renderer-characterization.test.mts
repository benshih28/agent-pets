import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { PET_ATLAS_MOTIONS } from '#shared/types/pet-atlas.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

test('status panel preserves dashboard and settings navigation contracts', () => {
  const source = [
    '../src/components/StatusPanel.vue',
    '../src/composables/usePanelHostRequests.ts',
    '../src/components/status-panel/StatusPanelSessions.vue',
    '../src/components/status-panel/StatusPanelUsage.vue',
    '../src/components/status-panel/StatusPanelHistory.vue',
    '../src/components/status-panel/SettingsPage.vue',
    '../src/composables/useRovingTabs.ts',
    '../src/utils/tab-navigation.ts',
    '../src/components/ui/SegmentedControl.vue',
    '../src/utils/settingsRegistry.ts',
  ].map(read).join('\n')
  for (const id of ['sessions', 'usage', 'history', 'language', 'appearance', 'desktop', 'plugins', 'pets', 'growth', 'advanced', 'general', 'integrations']) {
    assert.ok(source.includes(`'${id}'`), `missing tab id ${id}`)
  }
  assert.match(source, /'tablist'/)
  assert.match(source, /role="tabpanel"/)
  assert.match(source, /ArrowRight/)
  assert.match(source, /readStored\(STORAGE_KEYS\.settingsGroup\)/)
  assert.match(source, /onPanelOpenPluginView/)
  assert.match(source, /store\.decidePermission\(store\.permissionRequest\.requestId, \$event\)/)
  assert.match(source, /store\.clearOfflineSessions\(\)/)
  assert.match(source, /store\.sessionList\.filter\(session => session\.state !== 'offline'\)/)
  const shell = read('../src/components/StatusPanel.vue')
  assert.match(shell, /defineAsyncComponent\(\(\) => import\('#src\/components\/status-panel\/SettingsPage\.vue'\)\)/)
  assert.match(shell, /void import\('#src\/components\/status-panel\/SettingsPage\.vue'\)/)
  assert.match(read('../src/components/status-panel/SettingsPage.vue'), /defineAsyncComponent\(\(\) => import\('#src\/components\/status-panel\/SettingsAppearance\.vue'\)\)/)
})

test('plugin panel preserves install, settings, diagnostics and notification actions', () => {
  const dir = '../src/components/plugin-panel/'
  const source = [
    '../src/components/PluginPanel.vue',
    '../src/components/plugin-panel/PluginToastStack.vue',
    '../src/components/ui/Toast.vue',
    ...readdirSync(new URL(dir, import.meta.url)).filter(name => name.endsWith('.vue')).map(name => `${dir}${name}`),
  ].map(read).join('\n')
  for (const key of [
    'pluginInstalledHeading', 'pluginCatalogHeading', 'plugins.sectionSettings',
    'pluginDiagnosticsHeading', 'pluginNotificationsHeading', 'pluginCommandsHeading',
  ]) assert.ok(source.includes(key), `missing visible section ${key}`)
  for (const action of [
    'openPluginPanel' + 'View', 'invokePlugin' + 'Command', 'savePluginSettings',
    'markNotificationRead', 'requestRemove', 'confirmInstall',
  ]) assert.ok(source.includes(action), `missing action ${action}`)
  assert.match(source, /role="alert"|'alert'/)
  assert.match(source, /'status'/)
})

test('renderer panel and extracted component files stay below the 500-line target', () => {
  const components = [
    '../src/components/PluginPanel.vue',
    '../src/components/plugin-panel/PluginPanelDialogs.vue',

    '../src/components/StatusPanel.vue',
    '../src/components/status-panel/StatusPanelHistory.vue',
    '../src/components/status-panel/StatusPanelSessions.vue',
    '../src/components/status-panel/StatusPanelUsage.vue',
    '../src/components/status-panel/SettingsAdvanced.vue',
    '../src/components/status-panel/SettingsAppearance.vue',
    '../src/components/status-panel/SettingsDesktop.vue',
    '../src/components/status-panel/SettingsGrowth.vue',
    '../src/components/status-panel/SettingsLanguage.vue',
    '../src/components/status-panel/SettingsPets.vue',
    '../src/components/status-panel/SettingsPlugins.vue',
    '../src/components/status-panel/SettingsPage.vue',
    '../src/components/status-panel/SettingsNotifications.vue',
  ]
  const panelParts = readdirSync(new URL('../src/components/plugin-panel/', import.meta.url))
    .filter(name => name.endsWith('.vue')).map(name => `../src/components/plugin-panel/${name}`)
  for (const path of [...components, ...panelParts]) {
    assert.ok(read(path).split('\n').length < 500, `${path} exceeds the component line target`)
  }
})

test('pet animation cadence and terminal frame behavior stay fixed', () => {
  const source = read('../src/components/PetAnimation.vue')
  assert.deepEqual(
    [PET_ATLAS_MOTIONS.idle, PET_ATLAS_MOTIONS.waving, PET_ATLAS_MOTIONS.jumping].map(({ name, row, frameDurations }) => [name, row, frameDurations]),
    [['idle', 0, [280, 110, 110, 140, 140, 320]], ['waving', 3, [140, 140, 140, 280]], ['jumping', 4, [140, 140, 140, 140, 280]]],
  )
  assert.match(source, /from '#shared\/types\/pet-atlas\.ts'/)
  assert.doesNotMatch(source, /const motions\b|const CELL_[WH]\b/)
  assert.ok(source.includes('刻意停在最後一格'))
  assert.ok(source.includes('等 store 回報下一個狀態'))
  assert.match(source, /function frameDelay\(\): number/)
  assert.match(source, /frameTimerId = setTimeout\(animationStep, frameDelay\(\)\)/)
  assert.match(source, /document\.addEventListener\('visibilitychange', handleDocumentVisibilityChange\)/)
  assert.doesNotMatch(source, /setTimeout\(tick, frameDelay\(\)\)/)
  const desktopPet = read('../src/components/DesktopPet.vue')
  assert.match(desktopPet, /petAnimationFrozen = computed\([\s\S]*petLowFps = computed\(\(\) => store\.petWindowMode\.mode === 'mini' \|\| shimejiReducedMotion\.value\)/)
  assert.match(desktopPet, /:freeze="petAnimationFrozen"/)
})

test('settings header, numerics, plugins CTA and server banner keep their UI contracts', () => {
  const css = read('../src/components/StatusPanel.css')
  assert.match(css, /\.settings-panel-title\) \{\s*display: flex;/)
  assert.match(css, /breadcrumb-current\) \{[^}]*text-overflow: ellipsis/)
  assert.match(read('../shared/styles/tokens.css'), /--builtin-organic-font-heading: 'Lining Digits'/)
  assert.match(read('../src/styles/base.css'), /font-family: 'Lining Digits';[\s\S]*unicode-range: U\+0030-0039/)
  const panel = read('../src/components/PluginPanel.vue')
  assert.equal((panel.match(/plugins\.enablePlugins/g) ?? []).length, 1)
  assert.doesNotMatch(read('../src/components/plugin-panel/PluginInstalledList.vue'), /enablePlugins/)
  const banner = read('../src/components/status-panel/ServerHealthBanner.vue')
  assert.match(banner, /aria-expanded/)
  assert.doesNotMatch(banner, /attempt/)
  const zh = JSON.parse(read('../shared/locales/zh-TW.json')) as Record<string, string>
  assert.doesNotMatch(zh.presentationMcpSection, /[A-Za-z]/)
})

test('panel header shows overflow menu, settings and close in that order', () => {
  const source = read('../src/components/StatusPanel.vue')
  const right = source.slice(source.indexOf('<div class="header-right">'))
  const more = right.indexOf('<ActionMenu')
  const settings = right.indexOf('store.openSettings()')
  const close = right.indexOf('store.closePanel()')
  assert.ok(more > -1 && more < settings && settings < close)
  assert.doesNotMatch(right.slice(0, close), /setDndEnabled\(!store|setPanelPinned\(!store/)
  assert.match(source, /role: 'menuitemcheckbox'/)
  assert.match(source, /id: 'theme'/)
  assert.match(source, /header-more-dot/)
})
