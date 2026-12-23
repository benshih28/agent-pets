import assert from 'node:assert/strict'
import test from 'node:test'
import type { BrowserWindow } from 'electron'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import { createWindowVisibility } from '../electron/main/window-visibility.ts'
import type { WindowsFullscreenState } from '../electron/windows-fullscreen-detector.ts'
import { fakeBrowserWindow } from './support/fake-electron.mts'
import { fakeWindowPair } from './support/window-pair.mts'

function setup(platform: NodeJS.Platform) {
  const log: string[] = []
  const visible = { pet: true, panel: false }
  const flags = { requests: false, attention: false, fullscreenOption: true, capture: false }
  let change: (state: WindowsFullscreenState) => void = () => undefined
  const make = (name: 'pet' | 'panel'): BrowserWindow => fakeBrowserWindow({
    isDestroyed: () => false,
    isVisible: () => visible[name],
    hide: () => { visible[name] = false; log.push(`${name}.hide`) },
    showInactive: () => { visible[name] = true; log.push(`${name}.show`) },
    getNativeWindowHandle: () => Buffer.alloc(8, 1),
    setContentProtection: enabled => { log.push(`${name}.protect:${enabled}`) },
    setVisibleOnAllWorkspaces: (_visible, options) => { log.push(`${name}.spaces:${options?.visibleOnFullScreen}`) },
  })
  const visibility = createWindowVisibility({
    windows: fakeWindowPair({ pet: make('pet'), panel: make('panel') }),
    platform,
    contentProtectionSupported: true,
    preferences: () => ({
      fullscreenAutoHideEnabled: flags.fullscreenOption,
      captureExclusionEnabled: flags.capture,
      visibilityCapabilities: visibility.capabilities(),
    } as DesktopPreferences),
    syncCapabilities: () => null,
    hasActivePermissionRequests: () => flags.requests,
    hasPermissionAttention: () => flags.attention,
    onVisibilityChanged: () => undefined,
    createFullscreenDetector: onChange => {
      change = onChange
      return {
        available: true,
        start: () => true,
        stop: () => { log.push('stop') },
        refresh: () => undefined,
        setTargetWindows: () => undefined,
      }
    },
    logError: message => { log.push(message) },
  })
  const fullscreen = (pet: boolean, panel = false) => change({ petDisplayFullscreen: pet, panelDisplayFullscreen: panel })
  return { visibility, log, flags, visible, fullscreen }
}

test('Windows hides visible windows for a fullscreen app and brings back only those', () => {
  const h = setup('win32')
  h.visibility.startFullscreenDetector()
  h.fullscreen(true, true)
  assert.deepEqual(h.log, ['pet.hide'])
  assert.equal(h.visibility.isPetHiddenByFullscreen(), true)
  assert.equal(h.visibility.isPanelDisplayFullscreen(), true)
  h.fullscreen(false)
  assert.deepEqual(h.log, ['pet.hide', 'pet.show'])
})

test('a window the user hid or showed meanwhile is left alone', () => {
  const h = setup('win32')
  h.visibility.startFullscreenDetector()
  h.fullscreen(true)
  h.visibility.forgetAutoHidden('pet')
  h.fullscreen(false)
  assert.deepEqual(h.log, ['pet.hide'])
})

test('a pending permission request or a disabled option keeps the pet visible', () => {
  for (const flag of [{ requests: true }, { fullscreenOption: false }]) {
    const h = setup('win32')
    Object.assign(h.flags, flag)
    h.visibility.startFullscreenDetector()
    h.fullscreen(true)
    assert.deepEqual(h.log, [])
  }
})

test('capture protection is only written when it changes, and again for a new window', () => {
  const h = setup('win32')
  h.visibility.applyCaptureProtection()
  assert.deepEqual(h.log, [])
  h.flags.capture = true
  h.visibility.applyCaptureProtection()
  h.visibility.applyCaptureProtection()
  assert.deepEqual(h.log, ['pet.protect:true'])
  h.visibility.onClosed('pet')
  h.visibility.onPetCreated()
  assert.deepEqual(h.log, ['pet.protect:true', 'pet.protect:true'])
  h.flags.capture = false
  h.visibility.applyCaptureProtection()
  assert.equal(h.log.at(-1), 'pet.protect:false')
})

test('macOS leaves fullscreen Spaces unless a permission needs attention; other systems never touch Spaces', () => {
  const mac = setup('darwin')
  mac.visibility.applyMacFullscreenPolicy()
  mac.flags.attention = true
  mac.visibility.applyMacFullscreenPolicy()
  assert.deepEqual(mac.log, ['pet.spaces:false', 'panel.spaces:false', 'pet.spaces:true', 'panel.spaces:true'])
  const linux = setup('linux')
  linux.visibility.applyMacFullscreenPolicy()
  assert.deepEqual(linux.log, [])
})

test('dispose stops the detector and forgets hidden windows', () => {
  const h = setup('win32')
  h.visibility.startFullscreenDetector()
  h.fullscreen(true)
  h.visibility.dispose()
  h.visibility.dispose()
  assert.deepEqual(h.log, ['pet.hide', 'stop'])
})
