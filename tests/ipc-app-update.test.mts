import assert from 'node:assert/strict'
import test from 'node:test'
import { createAppUpdateIpc } from '../electron/ipc/app-update.ts'
import { IPC } from '#shared/ipc/contract.ts'
import type { AppUpdateState } from '#shared/types/app-update.ts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { fakeIpcSource, ipcEvent, ipcWindows, trustedIpcEvent } from './support/ipc-harness.mts'

const state: AppUpdateState = { currentVersion: '1.13.1', enabled: false, lastCheckedAt: null, lastResult: null, latestVersion: null }

function setup() {
  const { ipcMain, handlers } = createFakeIpcMain()
  const calls: string[] = []
  registerIpc(ipcMain, ipcWindows, { appUpdate: createAppUpdateIpc({
    getState: () => { calls.push('get'); return state },
    setEnabled: enabled => { calls.push(`set:${enabled}`); return { ...state, enabled } },
    checkNow: async () => { calls.push('check'); return { state, outcome: 'done' } },
    openRelease: async () => { calls.push('open'); return true },
  }) })
  return { handlers, calls, invoke: (channel: string, ...args: unknown[]) => handlers.get(channel)?.(trustedIpcEvent(channel), ...args) }
}

test('app update IPC registers four panel-only channels', () => {
  const { handlers } = setup()
  assert.deepEqual([...handlers.keys()].sort(), [
    IPC.appUpdate.checkAppUpdate.channel, IPC.appUpdate.getAppUpdateState.channel, IPC.appUpdate.openAppUpdateRelease.channel, IPC.appUpdate.setAppUpdateEnabled.channel,
  ].sort())
})

test('app update IPC rejects every channel from a sender that is not the panel window', async () => {
  const { handlers, calls } = setup()
  for (const channel of handlers.keys()) {
    for (const event of [ipcEvent('pet'), fakeIpcSource()]) assert.throws(() => handlers.get(channel)?.(event, true), /Unauthorized/, channel)
  }
  assert.deepEqual(calls, [])
})

test('setEnabled accepts only booleans and leaves state untouched otherwise', async () => {
  const { invoke, calls } = setup()
  assert.equal(((await invoke(IPC.appUpdate.setAppUpdateEnabled.channel, true)) as AppUpdateState).enabled, true)
  assert.deepEqual(calls, ['set:true'])
  for (const bad of ['true', 1, 0, null, undefined, {}, [], 'https://evil.example']) {
    assert.deepEqual(await invoke(IPC.appUpdate.setAppUpdateEnabled.channel, bad), state, String(bad))
  }
  assert.deepEqual(calls, ['set:true', ...Array(8).fill('get')])
})

test('check and open-release take no payload: extra arguments such as URLs are ignored', async () => {
  const { invoke, calls } = setup()
  assert.deepEqual(await invoke(IPC.appUpdate.checkAppUpdate.channel, 'https://evil.example/x'), { state, outcome: 'done' })
  assert.equal(await invoke(IPC.appUpdate.openAppUpdateRelease.channel, 'https://evil.example/x'), true)
  assert.equal(await invoke(IPC.appUpdate.getAppUpdateState.channel, { url: 'x' }), state)
  assert.deepEqual(calls, ['check', 'open', 'get'])
})
