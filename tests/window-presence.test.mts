import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { BrowserWindow } from 'electron'
import { IPC } from '#shared/ipc/contract.ts'
import { PANEL_BLUR_HIDE_DELAY_MS } from '#shared/utils/panel-layout.ts'
import { createWindowPresence } from '../electron/main/window-presence.ts'
import { fakeBrowserWindow, fakeWebContents } from './support/fake-electron.mts'

function setup(t: TestContext, options: { panel?: boolean; showPetInactive?: boolean } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const log: string[] = []
  const flags = { petDestroyed: false, dialogOpen: false, petFocused: false, panelFocused: false, fullscreen: false, loading: false }
  const visible = { pet: true, panel: false }
  const onLoad: Array<() => void> = []
  let paint: (() => void) | null = null
  const make = (name: 'pet' | 'panel'): BrowserWindow => fakeBrowserWindow({
    isDestroyed: () => name === 'pet' && flags.petDestroyed,
    isMinimized: () => false,
    isVisible: () => visible[name],
    isFocused: () => (name === 'pet' ? flags.petFocused : flags.panelFocused),
    show: () => { visible[name] = true; log.push(`${name}.show`) },
    showInactive: () => { visible[name] = true; log.push(`${name}.showInactive`) },
    hide: () => { visible[name] = false; log.push(`${name}.hide`) },
    focus: () => { log.push(`${name}.focus`) },
    setOpacity: value => { log.push(`${name}.opacity:${value}`) },
    contentView: { children: [] } as unknown as BrowserWindow['contentView'],
    webContents: fakeWebContents({
      isDestroyed: () => false,
      isLoading: () => flags.loading,
      once: ((_event: string, listener: () => void) => { onLoad.push(listener) }) as unknown as BrowserWindow['webContents']['once'],
      send: (channel: string, payload?: unknown) => { log.push(`send:${channel}:${JSON.stringify(payload)}`) },
      beginFrameSubscription: ((_dirty: boolean, callback: () => void) => { paint = callback }) as BrowserWindow['webContents']['beginFrameSubscription'],
      endFrameSubscription: () => undefined,
    }),
  })
  const pet = make('pet')
  let panel: BrowserWindow | null = options.panel === false ? null : make('panel')
  const presence = createWindowPresence({
    windows: {
      pet: () => pet,
      panel: () => panel,
      all: () => [pet, panel],
      createPet: () => undefined,
      createPanel: () => undefined,
      ensure: () => { log.push('ensure'); panel ??= make('panel'); return true },
      replaceBrokenPanel: () => { log.push('replaceBroken') },
      reloadRenderers: () => undefined,
    },
    visibility: { forgetAutoHidden: name => { log.push(`forget:${name}`) }, isPanelDisplayFullscreen: () => flags.fullscreen },
    showPetInactive: () => options.showPetInactive ?? false,
    isDialogOpen: () => flags.dialogOpen,
    expandDockedPet: () => { log.push('expand') },
    applyPanelSize: () => { log.push('size') },
    closePluginView: reason => { log.push(`closeView:${reason}`) },
    isPluginView: (_view): _view is never => false,
    onChanged: () => { log.push('changed') },
  })
  t.after(() => presence.dispose())
  return { presence, log, flags, visible, paint: () => paint?.(), loaded: () => { for (const listener of onLoad.splice(0)) listener() } }
}

const sentTo = (log: string[], channel: string) => log.filter(entry => entry.startsWith(`send:${channel}:`))

test('toggling the panel recreates it when missing, opens it restored, and hides it when shown', t => {
  const h = setup(t, { panel: false })
  h.presence.togglePanel()
  assert.equal(h.visible.panel, true)
  assert.equal(h.log[0], 'ensure')
  assert.ok(!h.log.some(entry => entry.startsWith('closeView')), 'restoring keeps the plugin view')
  assert.deepEqual(sentTo(h.log, IPC.windowControls.onPanelOpened.channel), [`send:${IPC.windowControls.onPanelOpened.channel}:{"restore":true}`])
  h.log.length = 0
  h.presence.togglePanel()
  assert.deepEqual(h.log, ['forget:panel', 'panel.hide'])
})

test('opening an open panel keeps it open and gives it focus', t => {
  const h = setup(t)
  h.presence.showPanel('restore')
  h.log.length = 0
  h.presence.showPanel('restore')
  assert.equal(h.visible.panel, true)
  assert.ok(h.log.includes('panel.focus') && !h.log.some(entry => entry === 'panel.hide' || entry.startsWith('closeView')))
})

test('the panel is shown transparent, then revealed on its first frame or after a timeout', t => {
  const h = setup(t)
  h.presence.showPanel()
  assert.ok(h.log.indexOf('panel.opacity:0') < h.log.indexOf('panel.show'))
  assert.ok(!h.log.includes('panel.opacity:1'))
  h.paint()
  assert.ok(h.log.includes('panel.opacity:1'))
  h.presence.hidePanel()
  h.log.length = 0
  h.presence.showPanel()
  t.mock.timers.tick(1_000)
  assert.ok(h.log.includes('panel.opacity:1'))
})

test('opening settings closes the plugin view and announces it after loading', t => {
  const h = setup(t)
  h.flags.loading = true
  h.presence.showPanel('settings', 'demo')
  assert.ok(h.log.includes('closeView:hidden'))
  assert.equal(sentTo(h.log, IPC.windowControls.onPanelOpenSettings.channel).length, 0)
  h.loaded()
  assert.equal(sentTo(h.log, IPC.windowControls.onPanelOpenSettings.channel).length, 1)
  assert.equal(sentTo(h.log, IPC.pluginFeed.onPanelOpenPluginView.channel).length, 1)
})

test('losing focus hides the panel unless it is pinned, modal, or covered by a fullscreen app', t => {
  const cases: Array<[string, (h: ReturnType<typeof setup>) => void, boolean]> = [
    ['plain blur', () => undefined, false],
    ['pinned', h => h.presence.setBlurLock({ pinned: true }), true],
    ['modal', h => h.presence.setBlurLock({ modal: true }), true],
    ['dialog', h => { h.flags.dialogOpen = true }, true],
    ['pet focused', h => { h.flags.petFocused = true }, true],
    ['fullscreen', h => { h.flags.fullscreen = true }, true],
    ['focused again', h => { h.flags.panelFocused = true }, true],
  ]
  const h = setup(t)
  for (const [name, arrange, staysOpen] of cases) {
    h.presence.setBlurLock({ pinned: false, modal: false })
    Object.assign(h.flags, { dialogOpen: false, petFocused: false, fullscreen: false, panelFocused: false })
    h.visible.panel = true
    arrange(h)
    h.presence.onPanelBlurred()
    t.mock.timers.tick(PANEL_BLUR_HIDE_DELAY_MS)
    assert.equal(h.visible.panel, staysOpen, name)
  }
})

test('pinning the panel or opening a modal while the blur delay runs keeps it open', t => {
  for (const lock of [{ pinned: true }, { modal: true }]) {
    const h = setup(t)
    h.visible.panel = true
    h.presence.onPanelBlurred()
    h.presence.setBlurLock(lock)
    t.mock.timers.tick(PANEL_BLUR_HIDE_DELAY_MS)
    assert.equal(h.visible.panel, true)
    t.mock.timers.reset()
  }
})

test('opening the panel expands a docked pet before sizing and showing the panel', t => {
  const h = setup(t)
  h.presence.showPanel()
  assert.deepEqual(h.log.filter(entry => ['expand', 'size', 'panel.show'].includes(entry)), ['expand', 'size', 'panel.show'])
})

test('dispose and a closed panel cancel the pending hide; the modal lock ends with the panel', t => {
  const h = setup(t)
  for (const stop of [h.presence.dispose, h.presence.onPanelClosed]) {
    h.visible.panel = true
    h.presence.onPanelBlurred()
    stop()
    t.mock.timers.tick(PANEL_BLUR_HIDE_DELAY_MS)
    assert.equal(h.visible.panel, true)
  }
  h.presence.setBlurLock({ modal: true })
  h.presence.onPanelClosed()
  h.presence.onPanelBlurred()
  t.mock.timers.tick(PANEL_BLUR_HIDE_DELAY_MS)
  assert.equal(h.visible.panel, false)
})

test('hiding the pet hides both windows and forgets that fullscreen hid them', t => {
  const h = setup(t)
  h.visible.panel = true
  h.presence.hidePet()
  assert.deepEqual(h.log, ['forget:pet', 'forget:panel', 'panel.hide', 'pet.hide', 'changed'])
})

test('showing the pet does not take focus when it could leave another fullscreen Space', t => {
  const h = setup(t, { showPetInactive: true })
  h.presence.showPet()
  assert.ok(h.log.includes('pet.showInactive') && !h.log.includes('pet.focus'))
})

test('the pet counts as visible only while its window is alive and shown', t => {
  const h = setup(t)
  assert.equal(h.presence.isPetVisible(), true)
  h.visible.pet = false
  assert.equal(h.presence.isPetVisible(), false)
  h.visible.pet = true
  h.flags.petDestroyed = true
  assert.equal(h.presence.isPetVisible(), false)
})
