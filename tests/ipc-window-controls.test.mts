import assert from 'node:assert/strict'
import test from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { createWindowControlsIpc, type WindowControlsIpcDependencies } from '../electron/ipc/window-controls.ts'
import { fakeBrowserWindow } from './support/fake-electron.mts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { ipcEvent, ipcWindows, trustedIpcEvent } from './support/ipc-harness.mts'

function createDeps(overrides: Partial<WindowControlsIpcDependencies>): WindowControlsIpcDependencies {
  return {
    getPetWindow: () => null,
    getDesktopPreferences: () => ({ rightClickHideEnabled: true }),
    setPanelBlurLock: () => undefined,
    requestPanelMinimum: () => undefined,
    resetPanelSize: () => undefined,
    resizePet: () => undefined,
    setPetContentHeight: () => undefined,
    hidePetWindow: () => undefined,
    togglePanel: () => undefined,
    openPanel: () => undefined,
    hidePanel: () => undefined,
    quit: () => undefined,
    relaunch: () => undefined,
    exit: () => undefined,
    publishPresentationStatus: () => undefined,
    ...overrides,
  }
}

test('window control IPC keeps sender scopes, bounds clamps, and hidden-pet preferences', () => {
  const { ipcMain, listeners: handlers } = createFakeIpcMain()
  const calls: string[] = []
  const petWindow = fakeBrowserWindow({ setIgnoreMouseEvents: (ignore: boolean) => { calls.push(`passthrough:${ignore}`) } })
  let rightClickHideEnabled = true
  let status: unknown = null
  registerIpc(ipcMain, ipcWindows, { windowControls: createWindowControlsIpc({
    // Click-through is disabled on Linux (PET-06); pin a supporting platform so CI on ubuntu matches.
    platform: 'darwin',
    getPetWindow: () => petWindow,
    getDesktopPreferences: () => ({ rightClickHideEnabled }),
    setPanelBlurLock: lock => calls.push(`blur-lock:${JSON.stringify(lock)}`),
    requestPanelMinimum: size => calls.push(`panel-minimum:${JSON.stringify(size)}`),
    resetPanelSize: () => calls.push('panel-reset-size'),
    resizePet: size => calls.push(`pet-size:${JSON.stringify(size)}`),
    setPetContentHeight: height => calls.push(`content-height:${height}`),
    hidePetWindow: () => calls.push('hide-pet'),
    togglePanel: () => calls.push('toggle-panel'),
    openPanel: () => calls.push('open-panel'),
    hidePanel: () => calls.push('panel-hide'),
    quit: () => calls.push('quit'),
    relaunch: () => calls.push('relaunch'),
    exit: code => calls.push(`exit:${code}`),
    publishPresentationStatus: value => { status = value },
  }) })
  const send = (channel: string, ...args: unknown[]) => handlers.get(channel)?.(trustedIpcEvent(channel), ...args)
  assert.equal(handlers.size, 13)
  const arrayWithFields = Object.assign([], { ignore: true, release: true, pinned: true, modal: true, width: 300, height: 300 })
  for (const malformed of [null, undefined, 'x', 7, true, [], arrayWithFields]) {
    for (const channel of [
      IPC.windowControls.setMousePassthrough.channel,
      IPC.windowControls.resizePanel.channel,
      IPC.windowControls.setPanelBlurLock.channel,
      IPC.windowControls.resizeWindow.channel,
      IPC.windowControls.reportContentHeight.channel,
    ]) send(channel, malformed)
  }
  assert.deepEqual(calls, [])
  send(IPC.windowControls.setMousePassthrough.channel, { ignore: true })
  send(IPC.windowControls.requestPetHide.channel)
  send(IPC.windowControls.resizePanel.channel, { width: 960, height: 800 })
  send(IPC.windowControls.resizePanel.channel, { width: 460, height: 720 })
  send(IPC.windowControls.resizePanel.channel, { width: 9_999, height: -1 })
  send(IPC.windowControls.resizePanel.channel, { width: 460, height: Number.NaN })
  send(IPC.windowControls.resizePanel.channel, { release: true })
  send(IPC.windowControls.resizePanel.channel, { release: 'yes' })
  send(IPC.windowControls.resetPanelSize.channel)
  send(IPC.windowControls.setPanelBlurLock.channel, { pinned: true, modal: 'yes', extra: 1 })
  send(IPC.windowControls.setPanelBlurLock.channel, { modal: false })
  send(IPC.windowControls.setPanelBlurLock.channel, { pinned: 'x' })
  send(IPC.windowControls.togglePanel.channel)
  send(IPC.windowControls.openPanel.channel)
  send(IPC.windowControls.hidePanel.channel)
  send(IPC.windowControls.resizeWindow.channel, { width: 2_000, height: 20 })
  send(IPC.windowControls.reportContentHeight.channel, { height: 1_800 })
  send(IPC.windowControls.quitApp.channel)
  send(IPC.windowControls.restartApp.channel)
  send(IPC.windowControls.publishPresentationStatus.channel, { dnd: true, activePets: [] })
  assert.deepEqual(calls, [
    'passthrough:true',
    'hide-pet',
    'panel-minimum:{"width":960,"height":800}',
    'panel-minimum:{"width":460,"height":720}',
    'panel-minimum:{"width":9999,"height":0}',
    'panel-minimum:null',
    'panel-reset-size',
    'blur-lock:{"pinned":true}',
    'blur-lock:{"modal":false}',
    'toggle-panel',
    'open-panel',
    'panel-hide',
    'pet-size:{"width":1600,"height":80}',
    'content-height:1600',
    'quit',
    'relaunch',
    'exit:0',
  ])
  rightClickHideEnabled = false
  const before = calls.length
  send(IPC.windowControls.requestPetHide.channel)
  assert.equal(calls.length, before)
  assert.deepEqual(status, { activePets: [], dnd: true, enabled: true })
  assert.deepEqual([...handlers.keys()], [
    IPC.windowControls.setMousePassthrough.channel,
    IPC.windowControls.requestPetHide.channel,
    IPC.windowControls.togglePanel.channel,
    IPC.windowControls.openPanel.channel,
    IPC.windowControls.resizePanel.channel,
    IPC.windowControls.resetPanelSize.channel,
    IPC.windowControls.setPanelBlurLock.channel,
    IPC.windowControls.hidePanel.channel,
    IPC.windowControls.resizeWindow.channel,
    IPC.windowControls.reportContentHeight.channel,
    IPC.windowControls.quitApp.channel,
    IPC.windowControls.restartApp.channel,
    IPC.windowControls.publishPresentationStatus.channel,
  ])
})


test('click-through is never enabled on Linux where mouse-move cannot be forwarded', () => {
  const { ipcMain, listeners } = createFakeIpcMain()
  const calls: string[] = []
  const petWindow = fakeBrowserWindow({
    setIgnoreMouseEvents: (ignore: boolean) => { calls.push(`passthrough:${ignore}`) },
  })
  registerIpc(ipcMain, ipcWindows, { windowControls: createWindowControlsIpc(createDeps({
    platform: 'linux',
    getPetWindow: () => petWindow,
  })) })
  const handler = listeners.get(IPC.windowControls.setMousePassthrough.channel)
  handler?.(ipcEvent('pet'), { ignore: true })
  handler?.(ipcEvent('pet'), { ignore: false })
  assert.deepEqual(calls, ['passthrough:false'])
})
