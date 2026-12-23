import assert from 'node:assert/strict'
import test from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { createAdapterIpc } from '../electron/ipc/adapters.ts'
import type { AgentAdapterRegistry } from '../electron/agent-adapter.ts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { fakeIpcSource, ipcEvent, ipcWindows, trustedIpcEvent } from './support/ipc-harness.mts'

// registry 的 adapters/normalize 與這些測試無關，回傳資料也只保留斷言用到的欄位，所以只實作被呼叫的方法。
function asRegistry(ports: object): AgentAdapterRegistry {
  return ports as unknown as AgentAdapterRegistry
}

test('adapter IPC is panel-scoped and never installs the observe-only adapter', async () => {
  const { ipcMain, handlers } = createFakeIpcMain()
  const calls: unknown[][] = []
  const registry = asRegistry({
    listStatuses: async () => [{ id: 'codex', installed: true }],
    diagnose: async (id: string) => { calls.push(['diagnose', id]); return { id } },
    install: async (id: string) => { calls.push(['install', id]); return { id, installed: true } },
    uninstall: async (id: string) => { calls.push(['uninstall', id]); return { id, installed: false } },
  })
  registerIpc(ipcMain, ipcWindows, { adapters: createAdapterIpc({
    adapters: registry,
  }) })
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)?.(trustedIpcEvent(channel), ...args)

  assert.deepEqual([...handlers.keys()], [
    IPC.adapters.checkIntegration.channel,
    IPC.adapters.diagnoseAdapter.channel,
    IPC.adapters.installAdapter.channel,
    IPC.adapters.uninstallAdapter.channel,
  ])
  assert.deepEqual(await invoke(IPC.adapters.checkIntegration.channel), { adapters: [{ id: 'codex', installed: true }] })
  assert.deepEqual(await invoke(IPC.adapters.diagnoseAdapter.channel, 'codex'), { ok: true, report: { id: 'codex' } })
  assert.deepEqual(await invoke(IPC.adapters.installAdapter.channel, 'generic-http'), { ok: false, error: 'Adapter is not installable' })
  assert.deepEqual(await invoke(IPC.adapters.uninstallAdapter.channel, 'generic-http'), { ok: false, error: 'Adapter is not uninstallable' })
  assert.deepEqual(await invoke(IPC.adapters.installAdapter.channel, 'codex'), { ok: true, status: { id: 'codex', installed: true } })
  assert.deepEqual(await invoke(IPC.adapters.uninstallAdapter.channel, 'codex'), { ok: true, status: { id: 'codex', installed: false } })
  assert.deepEqual(calls, [['diagnose', 'codex'], ['install', 'codex'], ['uninstall', 'codex']])
})

test('the pet may read integration status for first-run onboarding; diagnose stays panel-only', async () => {
  const { ipcMain, handlers } = createFakeIpcMain()
  registerIpc(ipcMain, ipcWindows, { adapters: createAdapterIpc({
    adapters: asRegistry({ listStatuses: async () => [], diagnose: async () => ({}) }),
  }) })
  assert.deepEqual(await handlers.get(IPC.adapters.checkIntegration.channel)!(ipcEvent('pet')), { adapters: [] })
  assert.deepEqual(await handlers.get(IPC.adapters.checkIntegration.channel)!(ipcEvent('panel')), { adapters: [] })
  await assert.rejects(async () => handlers.get(IPC.adapters.checkIntegration.channel)!(fakeIpcSource()), /Unauthorized/)
  await assert.rejects(async () => handlers.get(IPC.adapters.diagnoseAdapter.channel)!(ipcEvent('pet'), 'codex'), /Unauthorized/)
})
