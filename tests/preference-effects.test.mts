import assert from 'node:assert/strict'
import test from 'node:test'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import type { PetWindowMode } from '#shared/types/pet-window.ts'
import { DESKTOP_PREFERENCE_DEFAULTS } from '../electron/desktop-preferences.ts'
import { applyPreferenceEffects } from '../electron/main/preference-effects.ts'

const unsupported = { supported: false, mode: 'none' } as const
const base: DesktopPreferences = {
  ...DESKTOP_PREFERENCE_DEFAULTS,
  dndEnabled: false,
  edgeModeEnabled: true,
  achievementsEnabled: true,
  presentationMcpEnabled: true,
  launchAtStartupSupported: false,
  launchAtStartupStatus: 'unsupported',
  visibilityCapabilities: { captureExclusion: unsupported, fullscreenAutoHide: unsupported } as unknown as DesktopPreferences['visibilityCapabilities'],
}
const ALWAYS = ['capture', 'macFullscreen', 'fullscreen', 'detector', 'tray', 'broadcast', 'permissionSync']

function effects(previous: Partial<DesktopPreferences>, next: Partial<DesktopPreferences>, mode: PetWindowMode = 'normal'): string[] {
  const log: string[] = []
  const record = (entry: string) => () => { log.push(entry) }
  const applied = { ...base, ...next }
  applyPreferenceEffects({
    feed: () => ({ onVisibilityChanged: record('feed') }),
    placement: { mode: () => mode, applyMode: target => { log.push(`mode:${target.mode}`) } },
    visibility: {
      applyCaptureProtection: record('capture'),
      applyMacFullscreenPolicy: record('macFullscreen'),
      applyFullscreenState: record('fullscreen'),
      refreshFullscreenDetector: record('detector'),
    },
    permission: { applyClaudeRespond: value => { assert.equal(value, applied); log.push('claudeRespond') }, scheduleSync: record('permissionSync') },
    presentation: { clear: record('presentation') },
    growth: { reconcileFromHistory: record('reconcile') },
    broadcasts: { preferences: value => { assert.equal(value, applied); log.push('broadcast') } },
    rebuildTray: record('tray'),
  }, { ...base, ...previous }, applied)
  return log
}

test('every change refreshes window policies, the tray and both windows, in order', () => {
  assert.deepEqual(effects({}, { soundEnabled: !base.soundEnabled }), ALWAYS)
})

test('each preference triggers only its own extra effect', () => {
  const extra = (...args: Parameters<typeof effects>) => effects(...args).filter(entry => !ALWAYS.includes(entry))
  assert.deepEqual(extra({}, { dndEnabled: true }), ['feed', 'presentation'])
  assert.deepEqual(extra({ dndEnabled: true }, {}), ['feed'])
  assert.deepEqual(extra({}, { presentationMcpEnabled: false }), ['presentation'])
  assert.deepEqual(extra({}, { claudePermissionRespondEnabled: !base.claudePermissionRespondEnabled }), ['claudeRespond'])
  assert.deepEqual(extra({}, { claudePermissionWaitSeconds: base.claudePermissionWaitSeconds + 1 }), ['claudeRespond'])
  assert.deepEqual(extra({ achievementsEnabled: false }, {}), ['reconcile'])
  assert.deepEqual(extra({}, { achievementsEnabled: false }), [])
  assert.deepEqual(extra({}, { edgeModeEnabled: false }, 'edge'), ['mode:normal'])
  assert.deepEqual(extra({}, { edgeModeEnabled: false }, 'mini'), [])
})
