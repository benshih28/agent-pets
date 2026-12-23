import test from 'node:test'
import assert from 'node:assert/strict'
import { IPC } from '#shared/ipc/contract.ts'
import { createReliabilityIpc, type ReliabilityIpcDependencies } from '../electron/ipc/reliability.ts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { fakeIpcSource, ipcEvent, ipcWindows } from './support/ipc-harness.mts'

type RendererErrorReport = Parameters<ReliabilityIpcDependencies['reportRendererError']>[0]

function setup() {
  const { ipcMain, handlers, listeners } = createFakeIpcMain()
  const reports: RendererErrorReport[] = []
  let reloads = 0
  registerIpc(ipcMain, ipcWindows, { reliability: createReliabilityIpc({
    getServerHealth: () => ({ servers: [] }),
    retryServer: () => {},
    getSessionSnapshot: () => [],
    exportDiagnostics: async () => ({ ok: true }),
    reportRendererError: r => reports.push(r),
    reloadRenderers: () => { reloads += 1 },
  }) })
  return { handlers, listeners, reports, reloads: () => reloads }
}

test('renderer error reports are validated, truncated and attributed', () => {
  const ctx = setup()
  const send = ctx.listeners.get(IPC.reliability.reportRendererError.channel)!
  send(ipcEvent('panel'), { kind: 'vue', message: 'x'.repeat(2000), stack: 's'.repeat(5000) })
  send(ipcEvent('pet'), { kind: 'bogus', message: 'm' })
  send(ipcEvent('pet'), { message: 42 })
  send(ipcEvent('pet'), null)
  assert.equal(ctx.reports.length, 2)
  assert.equal(ctx.reports[0].message.length, 500)
  assert.equal(ctx.reports[0].stack?.length, 2000)
  assert.equal(ctx.reports[0].window, 'panel')
  assert.equal(ctx.reports[1].kind, 'error')
  assert.equal(ctx.reports[1].window, 'pet')
})

test('reports are rate limited and untrusted senders are ignored', () => {
  const ctx = setup()
  const send = ctx.listeners.get(IPC.reliability.reportRendererError.channel)!
  for (let i = 0; i < 100; i += 1) send(ipcEvent('pet'), { kind: 'error', message: 'm' })
  assert.equal(ctx.reports.length, 20)
  const untrusted = setup()
  untrusted.listeners.get(IPC.reliability.reportRendererError.channel)!(fakeIpcSource(), { kind: 'error', message: 'm' })
  untrusted.listeners.get(IPC.reliability.reloadRenderer.channel)!(fakeIpcSource())
  assert.equal(untrusted.reports.length, 0)
  assert.equal(untrusted.reloads(), 0)
  ctx.listeners.get(IPC.reliability.reloadRenderer.channel)!(ipcEvent('pet'))
  assert.equal(ctx.reloads(), 1)
})

test('privileged reliability invokes reject untrusted senders', async () => {
  const ctx = setup()
  await assert.rejects(async () => ctx.handlers.get(IPC.reliability.exportDiagnostics.channel)!(fakeIpcSource()))
  assert.throws(() => ctx.handlers.get(IPC.reliability.getServerHealth.channel)!(fakeIpcSource()))
})
