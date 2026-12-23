import assert from 'node:assert/strict'
import test from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { createIntegrationIpc } from '../electron/ipc/integrations.ts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { ipcWindows, trustedIpcEvent } from './support/ipc-harness.mts'

test('integration IPC keeps sender scope, source allowlist, and target validation', async () => {
  const { ipcMain, handlers } = createFakeIpcMain()
  const calls: string[] = []
  registerIpc(ipcMain, ipcWindows, { integrations: createIntegrationIpc({
    sendIntegrationTestEvent: async (source, sessionId, state) => { calls.push(`send:${source}:${sessionId}:${state}`) },
    waitForIntegrationTestReceipt: async sessionId => { calls.push(`wait:${sessionId}`) },
    installIntegration: target => { calls.push(`install:${target}`) },
    uninstallIntegration: target => { calls.push(`uninstall:${target}`) },
    agentConfigReady: async () => { calls.push('ready') },
  }) })
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)?.(trustedIpcEvent(channel), ...args)
  assert.deepEqual([...handlers.keys()], [
    IPC.integrations.testIntegration.channel,
    IPC.integrations.installIntegrations.channel,
    IPC.integrations.uninstallIntegrations.channel,
  ])
  assert.deepEqual(await invoke(IPC.integrations.testIntegration.channel, 'invalid'), { ok: false, error: 'Unsupported integration source' })
  assert.deepEqual(await invoke(IPC.integrations.installIntegrations.channel, 'invalid'), { ok: false, error: 'Unsupported integration target' })
  assert.deepEqual(await invoke(IPC.integrations.installIntegrations.channel, 'codex'), { ok: true })
  assert.deepEqual(await invoke(IPC.integrations.uninstallIntegrations.channel), { ok: true })
  assert.deepEqual(await invoke(IPC.integrations.uninstallIntegrations.channel, 'all'), { ok: true })
  assert.deepEqual(await invoke(IPC.integrations.installIntegrations.channel, 'all'), { ok: false, error: 'Unsupported integration target' })
  assert.equal(calls.filter(call => call.startsWith('send:')).length, 0)
  assert.deepEqual(calls, ['ready', 'install:codex', 'ready', 'uninstall:undefined', 'ready', 'uninstall:all'])
})
