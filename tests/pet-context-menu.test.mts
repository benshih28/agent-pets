import assert from 'node:assert/strict'
import test from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { createPetContextMenuIpc } from '../electron/ipc/pet-context-menu.ts'
import { buildPetContextMenuTemplate } from '../electron/pet-context-menu.ts'
import { fakeBrowserWindow } from './support/fake-electron.mts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { ipcEvent, ipcWindows } from './support/ipc-harness.mts'

const labels = { dnd: 'DND', miniMode: 'Mini', openPanel: 'Panel', openSettings: 'Settings', hidePet: 'Hide', quit: 'Quit' }

function fixture(mode: 'normal' | 'mini' = 'normal') {
  const calls: string[] = []
  const actions = {
    isDndEnabled: () => true,
    setDnd: (value: boolean) => calls.push(`dnd:${value}`),
    getPetMode: () => mode,
    toggleMiniMode: () => calls.push('mini'),
    openPanel: () => calls.push('panel'),
    openSettings: () => calls.push('settings'),
    hidePet: () => calls.push('hide'),
    quit: () => calls.push('quit'),
  }
  return { calls, actions }
}

test('menu reflects DND and mini state and routes every action', () => {
  const { calls, actions } = fixture('mini')
  const template = buildPetContextMenuTemplate(actions, labels)
  const byLabel = new Map(template.filter(item => item.label).map(item => [item.label, item]))
  assert.equal(byLabel.get('DND')?.checked, true)
  assert.equal(byLabel.get('Mini')?.checked, true)
  for (const label of ['Panel', 'Settings', 'Mini', 'Hide', 'Quit']) (byLabel.get(label)?.click as () => void)()
  ;(byLabel.get('DND')?.click as (item: { checked: boolean }) => void)({ checked: false })
  assert.deepEqual(calls, ['panel', 'settings', 'mini', 'hide', 'quit', 'dnd:false'])
})

test('only the trusted pet window can open the menu', () => {
  const { actions } = fixture()
  const { ipcMain, listeners } = createFakeIpcMain()
  const popups: unknown[] = []
  const petWindow = fakeBrowserWindow()
  registerIpc(ipcMain, ipcWindows, { petContextMenu: createPetContextMenuIpc({
    getPetWindow: () => petWindow,
    actions,
    labels: () => labels,
    popup: (template, window) => popups.push({ size: template.length, window }),
  }) })
  listeners.get(IPC.petContextMenu.showPetContextMenu.channel)?.(ipcEvent('panel'))
  assert.equal(popups.length, 0)
  listeners.get(IPC.petContextMenu.showPetContextMenu.channel)?.(ipcEvent('pet'))
  assert.equal(popups.length, 1)
})
