import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { OnboardingStore } from '../electron/onboarding-state.ts'
import { createOnboardingIpc } from '../electron/ipc/onboarding.ts'
import { IPC } from '#shared/ipc/contract.ts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { fakeService } from './support/fake-service.mts'
import { tempDirectory } from './support/temp-dir.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { fakeIpcSource, ipcWindows, trustedIpcEvent } from './support/ipc-harness.mts'

test('onboarding state persists completion, skip and reset in a temp dir', (t) => {
  const dir = tempDirectory(t, 'agent-pets-onboarding-')
  let clock = 1000
  const store = new OnboardingStore(path.join(dir, 'nested', 'onboarding.json'), () => (clock += 1))
  assert.deepEqual(store.get(), { version: 1 })
  assert.equal(store.update('skipped').skippedAt, 1001)
  assert.equal(new OnboardingStore(path.join(dir, 'nested', 'onboarding.json')).get().skippedAt, 1001)
  assert.equal(store.update('completed').completedAt, 1002)
  assert.deepEqual(store.update('reset'), { version: 1 })
  fs.writeFileSync(path.join(dir, 'nested', 'onboarding.json'), '{ not json')
  assert.deepEqual(store.get(), { version: 1 })
})

test('onboarding IPC checks the sender and rejects unknown actions', async () => {
  const { ipcMain, handlers } = createFakeIpcMain()
  const updates: string[] = []
  registerIpc(ipcMain, ipcWindows, { onboarding: createOnboardingIpc({
    store: fakeService<OnboardingStore>({ get: () => ({ version: 1 }), update: (action: string) => { updates.push(action); return { version: 1 } } }),
  }) })
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)?.(trustedIpcEvent(channel), ...args)
  assert.deepEqual(invoke(IPC.onboarding.getOnboardingState.channel), { version: 1 })
  assert.equal(invoke(IPC.onboarding.updateOnboardingState.channel, 'bogus'), null)
  assert.deepEqual(invoke(IPC.onboarding.updateOnboardingState.channel, 'completed'), { version: 1 })
  assert.deepEqual(updates, ['completed'])
  assert.throws(() => handlers.get(IPC.onboarding.updateOnboardingState.channel)?.(fakeIpcSource(), 'skipped'), /Unauthorized/)
  assert.deepEqual(updates, ['completed'])
})
