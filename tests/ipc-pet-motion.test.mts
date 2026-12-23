import assert from 'node:assert/strict'
import test from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { createPetMotionIpc } from '../electron/ipc/pet-motion.ts'
import { registerIpc } from '../electron/ipc/register.ts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { fakeIpcSource, ipcEvent, ipcWindows } from './support/ipc-harness.mts'

test('pet motion IPC accepts only the pet window and only well-formed payloads', () => {
  const { ipcMain, listeners } = createFakeIpcMain()
  const calls: string[] = []
  registerIpc(ipcMain, ipcWindows, { petMotion: createPetMotionIpc({
    startDrag: () => { calls.push('start') },
    endDrag: moved => { calls.push(`end:${moved}`) },
    hover: () => { calls.push('hover') },
    walk: deltaX => { calls.push(`walk:${deltaX}`) },
  }) })
  const { startDrag, notifyDragEnd, notifyPetHover, shimejiWalkStep } = IPC.petMotion
  const pet = ipcEvent('pet')
  for (const event of [startDrag, notifyDragEnd, notifyPetHover, shimejiWalkStep]) {
    listeners.get(event.channel)!(fakeIpcSource(), { moved: true, deltaX: 10 })
  }
  assert.deepEqual(calls, [])

  listeners.get(startDrag.channel)!(pet)
  // 陣列上掛欄位不算合法的 payload。
  listeners.get(notifyDragEnd.channel)!(pet, Object.assign([], { moved: true }))
  listeners.get(notifyDragEnd.channel)!(pet, { moved: true })
  listeners.get(notifyPetHover.channel)!(pet)
  for (const payload of [Object.assign([], { deltaX: 100 }), 'x', null, { deltaX: Number.NaN }, { deltaX: '5' }, { deltaX: 100 }]) {
    listeners.get(shimejiWalkStep.channel)!(pet, payload)
  }
  assert.deepEqual(calls, ['start', 'end:false', 'end:true', 'hover', 'walk:100'])
})
