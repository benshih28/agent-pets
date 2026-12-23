import assert from 'node:assert/strict'
import test from 'node:test'
import type { QuotaUsageResult } from '#shared/types/quota.ts'
import { IPC } from '#shared/ipc/contract.ts'
import { createQuotaIpc } from '../electron/ipc/quota.ts'
import { createQuotaReadings } from '../electron/quota/readings.ts'
import { broadcast } from '../electron/ipc/emit.ts'
import { fakeBrowserWindow, fakeWebContents } from './support/fake-electron.mts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { ipcEvent, ipcWindows } from './support/ipc-harness.mts'

test('quota IPC normalizes force, stores a snapshot, and broadcasts to live windows', async () => {
  const { ipcMain, handlers } = createFakeIpcMain()
  const calls: unknown[] = []
  const sent: unknown[] = []
  const usage: QuotaUsageResult = { updatedAt: '2026-01-01T00:00:00.000Z', providers: [] }
  const liveWindow = fakeBrowserWindow({
    isDestroyed: () => false,
    webContents: fakeWebContents({ send: (...args: unknown[]) => { sent.push(args) } }),
  })
  const destroyedWindow = fakeBrowserWindow({ isDestroyed: () => true, webContents: fakeWebContents({ send: () => assert.fail('destroyed window must not receive quota') }) })
  registerIpc(ipcMain, ipcWindows, { quota: createQuotaIpc(createQuotaReadings({
    fetch: async force => { calls.push(`force:${force}`); return usage },
    record: value => { calls.push(value); return true },
    onRecorded: () => { calls.push('history-updated') },
    broadcast: value => broadcast([liveWindow, destroyedWindow], IPC.quota.onQuotaUsageUpdated, value),
    onFresh: () => { calls.push('fresh') },
    logError: () => undefined,
  })) })
  assert.deepEqual([...handlers.keys()], [IPC.quota.getQuotaUsage.channel])
  const result = await handlers.get(IPC.quota.getQuotaUsage.channel)?.(ipcEvent('panel'), 'true')
  assert.deepEqual(result, usage)
  assert.deepEqual(calls, ['force:false', usage, 'history-updated', 'fresh'])
  assert.deepEqual(sent, [[IPC.quota.onQuotaUsageUpdated.channel, usage]])
})
