import assert from 'node:assert/strict'
import test from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { createPermissionIpc } from '../electron/ipc/permission.ts'
import type { PermissionBroker } from '../electron/permission-broker.ts'
import type { PermissionAuditEntry, PermissionRequestView } from '#shared/types/permission.ts'
import { fakeService } from './support/fake-service.mts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { fakeIpcSource, ipcEvent, ipcWindows } from './support/ipc-harness.mts'

const requestView: PermissionRequestView = {
  requestId: 'request-a', adapterId: 'claude-code', agentId: 'agent-a', sessionId: 'session-a', generation: 1,
  action: 'Bash', description: '', details: [], truncatedChars: 0, risk: 'low', network: false, receivedAt: 0, expiresAt: 1,
  status: 'pending', allowedDecisions: ['allow_once', 'deny'], queuePosition: 1, queueSize: 1, hotkeyEligible: false, truncated: false,
}
const auditEntry: PermissionAuditEntry = { resolvedAt: 0, agentId: 'agent-a', action: 'bash', risk: 'low', status: 'allowed', terminalReason: 'allowed' }

test('permission IPC keeps request decisions bounded and sender-scoped', async () => {
  const { ipcMain, handlers, listeners } = createFakeIpcMain()
  const decisions: unknown[][] = []
  const reported: Array<string | null> = []
  let audit: PermissionAuditEntry[] = [auditEntry]
  let brokerAvailable = true
  const broker = {
    listRequests: () => [requestView],
    decide: async (...args: unknown[]) => { decisions.push(args); return { ok: true as const, status: 'allowed' as const } },
  }

  registerIpc(ipcMain, ipcWindows, { permission: createPermissionIpc({
    reportShown: requestId => { reported.push(requestId) },
    listAudit: () => audit,
    clearAudit: () => { audit = [] },
    getPermissionBroker: () => brokerAvailable ? fakeService<PermissionBroker>(broker) : null,
  }) })
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)?.(ipcEvent('pet'), ...args)
  const invokeFromPanel = (channel: string, ...args: unknown[]) => handlers.get(channel)?.(ipcEvent('panel'), ...args)

  assert.deepEqual([...handlers.keys()], [
    IPC.permission.initializePermissionRequests.channel,
    IPC.permission.decidePermission.channel,
    IPC.permission.listPermissionAudit.channel,
    IPC.permission.clearPermissionAudit.channel,
  ])
  for (const value of ['request-a', null, { requestId: 'request-a' }]) listeners.get(IPC.permission.reportShownPermission.channel)?.(ipcEvent('pet'), value)
  assert.deepEqual(reported, ['request-a', null, null])
  listeners.get(IPC.permission.reportShownPermission.channel)?.(ipcEvent('panel'), 'request-a')
  assert.equal(reported.length, 3, 'only the pet window shows the bubble')
  assert.deepEqual(await invoke(IPC.permission.initializePermissionRequests.channel), [requestView])
  assert.deepEqual(await invoke(IPC.permission.decidePermission.channel, null), { ok: false, error: 'invalid_decision' })
  assert.deepEqual(await invoke(IPC.permission.decidePermission.channel, { requestId: 'request-a', decision: 'allow' }), { ok: false, error: 'invalid_decision' })
  assert.deepEqual(await invoke(IPC.permission.decidePermission.channel, { requestId: 'request-a', decision: 'allow_once' }), { ok: true, status: 'allowed' })
  assert.deepEqual(await invokeFromPanel(IPC.permission.decidePermission.channel, { requestId: 'request-b', decision: 'deny', via: 'bubble' }), { ok: true, status: 'allowed' })
  assert.deepEqual(decisions, [['request-a', 'allow_once', 'bubble'], ['request-b', 'deny', 'panel']])
  await assert.rejects(async () => handlers.get(IPC.permission.decidePermission.channel)?.(fakeIpcSource(), { requestId: 'x', decision: 'deny' }))
  brokerAvailable = false
  assert.deepEqual(await invoke(IPC.permission.decidePermission.channel, { requestId: 'request-a', decision: 'deny' }), { ok: false, error: 'not_found' })

  assert.deepEqual(await invokeFromPanel(IPC.permission.listPermissionAudit.channel), [auditEntry])
  assert.deepEqual(await invokeFromPanel(IPC.permission.clearPermissionAudit.channel), { ok: true })
  assert.deepEqual(await invokeFromPanel(IPC.permission.listPermissionAudit.channel), [])
  for (const audited of [IPC.permission.listPermissionAudit, IPC.permission.clearPermissionAudit]) {
    assert.throws(() => handlers.get(audited.channel)?.(ipcEvent('pet')), /Unauthorized/)
  }
})
