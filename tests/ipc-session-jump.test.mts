import assert from 'node:assert/strict'
import test from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { createSessionJumpIpc } from '../electron/ipc/session-jump.ts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { fakeIpcSource, ipcEvent, ipcWindows } from './support/ipc-harness.mts'

function setup() {
  const { ipcMain, handlers } = createFakeIpcMain()
  const runs: unknown[] = []
  registerIpc(ipcMain, ipcWindows, { sessionJump: createSessionJumpIpc({
    runSessionJump: async (action, key) => { runs.push([action, key]); return { ok: true } },
  }) })
  return { handler: handlers.get(IPC.sessionJump.runSessionJump.channel)!, handlers, runs }
}

test('session jump IPC checks the sender, then passes a validated action and session key', async () => {
  const { handler, handlers, runs } = setup()
  assert.deepEqual([...handlers.keys()], [IPC.sessionJump.runSessionJump.channel])
  assert.deepEqual(await handler(ipcEvent('panel'), { action: 'switch-app', source: 'claude', sessionId: 'abc' }), { ok: true })
  assert.deepEqual(runs, [['switch-app', 'claude:abc']])
  await assert.rejects(async () => handler(fakeIpcSource(), { action: 'copy-path', source: 'claude', sessionId: 'abc' }))
  assert.equal(runs.length, 1)
})

test('session jump IPC rejects malformed payloads without running anything', async () => {
  const { handler, runs } = setup()
  const invalid: unknown[] = [
    undefined,
    null,
    'switch-app',
    [],
    { action: 'run-command', source: 'claude', sessionId: 'abc' },
    { action: 'open-folder', source: 'claude', sessionId: 'abc' },
    { action: 'show-folder', source: 'not-a-source', sessionId: 'abc' },
    { action: 'show-folder', source: 'claude', sessionId: '' },
    { action: 'show-folder', source: 'claude', sessionId: 'x'.repeat(257) },
    { action: 'show-folder', source: 'claude', sessionId: 42 },
    { action: 'show-folder', source: 'claude', sessionId: 'abc', path: '/Applications/Calculator.app' },
    { action: 'switch-app', source: 'claude', sessionId: 'abc', bundleId: 'com.apple.Terminal' },
  ]
  for (const payload of invalid) {
    assert.deepEqual(await handler(ipcEvent('panel'), payload), { ok: false, error: 'invalid_request' }, JSON.stringify(payload))
  }
  assert.deepEqual(runs, [])
})
