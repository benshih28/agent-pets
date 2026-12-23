import assert from 'node:assert/strict'
import test from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { createDesktopIpc } from '../electron/ipc/desktop.ts'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import type { PetWindowModeState } from '#shared/types/pet-window.ts'
import { UNSUPPORTED_DESKTOP_VISIBILITY_CAPABILITIES } from '#shared/types/desktop-visibility.ts'
import { SOUND_DEFAULTS } from '#shared/types/sound.ts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { ipcWindows, trustedIpcEvent } from './support/ipc-harness.mts'

const basePreferences: DesktopPreferences = {
  dndEnabled: false,
  dndUntil: null,
  notificationsEnabled: true,
  permissionBubbleEnabled: true,
  claudePermissionRespondEnabled: false,
  claudePermissionWaitSeconds: 30,
  presentationMcpEnabled: true,
  achievementsEnabled: true,
  edgeModeEnabled: false,
  shimejiEnabled: false,
  captureExclusionEnabled: false,
  fullscreenAutoHideEnabled: false,
  rightClickHideEnabled: false,
  completionMarkersEnabled: true,
  sessionJumpEnabled: true,
  sessionJumpSwitchAppEnabled: true,
  ...SOUND_DEFAULTS,
  launchAtStartup: false,
  launchAtStartupSupported: false,
  launchAtStartupStatus: 'unsupported',
  locale: 'zh-TW',
  visibilityCapabilities: UNSUPPORTED_DESKTOP_VISIBILITY_CAPABILITIES,
}

test('desktop IPC uses injected stores and keeps mode and preference contracts', async () => {
  const { ipcMain, handlers } = createFakeIpcMain()
  const setModes: string[] = []
  const legacyFlags: boolean[] = []
  const updates: unknown[] = []
  const updatedPreferences: DesktopPreferences = { ...basePreferences, soundEnabled: false }
  const mode: PetWindowModeState = { mode: 'normal' }
  const opened: string[] = []

  registerIpc(ipcMain, ipcWindows, { desktop: createDesktopIpc({
    adoptLegacySound: enabled => { legacyFlags.push(enabled); return { ...basePreferences, soundEnabled: enabled } },
    updateDesktopPreferences: patch => { updates.push(patch); return updatedPreferences },
    currentPowerSaveState: () => true,
    petModeState: () => mode,
    setPetWindowMode: value => setModes.push(value),
    openLoginItemsSettings: async () => { opened.push('x'); return true },
  }) })
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)?.(trustedIpcEvent(channel), ...args)

  assert.deepEqual([...handlers.keys()], [
    IPC.desktop.setPetWindowMode.channel,
    IPC.desktop.initializePetWindowMode.channel,
    IPC.desktop.initializeDesktopPreferences.channel,
    IPC.desktop.setDesktopPreferences.channel,
    IPC.desktop.openLoginItemsSettings.channel,
    IPC.desktop.getPowerSaveState.channel,
  ])
  assert.equal(await invoke(IPC.desktop.setPetWindowMode.channel, 'unknown'), mode)
  assert.equal(await invoke(IPC.desktop.setPetWindowMode.channel, 'mini'), mode)
  assert.deepEqual(setModes, ['mini'])
  assert.deepEqual(await invoke(IPC.desktop.initializePetWindowMode.channel), mode)
  assert.deepEqual(await invoke(IPC.desktop.initializeDesktopPreferences.channel, true), { ...basePreferences, soundEnabled: true })
  assert.deepEqual(legacyFlags, [true])
  assert.deepEqual(await invoke(IPC.desktop.setDesktopPreferences.channel, { soundEnabled: false }), updatedPreferences)
  assert.deepEqual(updates, [{ soundEnabled: false }])
  assert.equal(await invoke(IPC.desktop.openLoginItemsSettings.channel, 'https://evil.example'), true)
  assert.deepEqual(opened, ['x'])
  assert.equal(await invoke(IPC.desktop.getPowerSaveState.channel), true)
})
