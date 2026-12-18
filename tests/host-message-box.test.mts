import assert from 'node:assert/strict'
import test from 'node:test'
import type { BrowserWindow, MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import { createHostMessageBox, type HostMessageBoxDeps } from '../electron/main/host-message-box.ts'
import { fakeService } from './support/fake-service.mts'
import { shouldHidePanelOnBlur } from '../src/utils/panel-layout.ts'

function setup(parent: BrowserWindow | undefined) {
  const states: boolean[] = []
  const pending: Array<(value: MessageBoxReturnValue) => void> = []
  const calls: unknown[][] = []
  let dialogOpen = false
  const show = createHostMessageBox({
    dialog: fakeService<HostMessageBoxDeps['dialog']>({
      showMessageBox: (...args: unknown[]) => {
        calls.push(args)
        assert.equal(shouldHidePanelOnBlur({ dialogOpen, petFocused: false, pinned: false, modalOpen: false }), false, 'blur while the box is open must not hide the panel')
        return new Promise<MessageBoxReturnValue>(resolve => pending.push(resolve))
      },
    }),
    parent: () => parent,
    setDialogOpen: open => { dialogOpen = open; states.push(open) },
  })
  return { show, states, pending, calls, isOpen: () => dialogOpen }
}

const answer = (response: number): MessageBoxReturnValue => ({ response, checkboxChecked: false })
const options: MessageBoxOptions = { message: 'end?', buttons: ['Cancel', 'End'] }

test('a host message box keeps the panel from hiding on blur until it closes', async () => {
  const parent = {} as BrowserWindow
  const { show, states, pending, calls, isOpen } = setup(parent)
  const result = show(options)
  assert.equal(isOpen(), true)
  assert.equal(calls[0][0], parent)
  pending[0](answer(1))
  assert.equal((await result).response, 1)
  assert.equal(isOpen(), false)
  assert.deepEqual(states, [true, false])
})

test('two overlapping boxes clear the flag only after the last one closes', async () => {
  const { show, pending, isOpen, calls } = setup(undefined)
  const first = show(options)
  const second = show(options)
  assert.equal(calls[0].length, 1, 'without a parent the box is shown unparented')
  pending[0](answer(0))
  await first
  assert.equal(isOpen(), true)
  pending[1](answer(0))
  await second
  assert.equal(isOpen(), false)
})

test('a failing box still clears the flag', async () => {
  const states: boolean[] = []
  const show = createHostMessageBox({
    dialog: fakeService<HostMessageBoxDeps['dialog']>({ showMessageBox: () => Promise.reject(new Error('boom')) }),
    parent: () => undefined,
    setDialogOpen: open => { states.push(open) },
  })
  await assert.rejects(show(options), /boom/)
  assert.deepEqual(states, [true, false])
})
