import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createPluginOperations, INSTALLATION_MEMORY } from '../electron/main/plugin-operations.ts'
import type { PluginSuite } from '../electron/main/plugin-suite.ts'
import { PluginSecretsStore } from '../electron/plugin-secrets.ts'
import { registryEntry } from './support/plugin-fixtures.mts'
import { tempDirectory } from './support/temp-dir.mts'

const ID = 'sample'

test('a fresh install never inherits secrets an earlier removal failed to delete, an update keeps them', async t => {
  const root = tempDirectory(t, 'plugin-operations-')
  const secrets = new PluginSecretsStore(root, { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() })
  let installed = false
  let deletable = true
  // 只有安裝會碰到的方法。
  const suite = {
    registry: {
      read: () => (installed ? [registryEntry(ID)] : []),
      plan: () => ({ kind: 'new', pluginId: ID }),
      install: () => { installed = true; mkdirSync(join(root, 'plugins', ID), { recursive: true }); return { ok: true, value: { id: ID } } },
    },
    preferences: { updatePlugin: () => {} },
    secrets: { remove: (id: string) => { if (!deletable) throw new Error('EBUSY'); secrets.remove(id) } },
    developerWatcher: { unwatch: () => {} },
    ...Object.fromEntries(Object.keys(INSTALLATION_MEMORY).map(name => [name, { clearPlugin: () => {} }])),
  } as unknown as PluginSuite
  const operations = createPluginOperations({
    suite: () => suite,
    contexts: { retire: () => {}, panelSnapshot: async () => ({ ok: true, value: { plugins: [{ id: ID }] } }) } as unknown as Parameters<typeof createPluginOperations>[0]['contexts'],
    sync: async () => {},
    sourceFolders: new Map(),
  })
  const install = () => operations.install('plan', { permissions: true, signature: true })

  assert.equal((await install()).ok, true, 'nothing on disk yet')
  secrets.set(ID, 'token', 'old', ['token'])
  assert.equal((await install()).ok, true)
  assert.equal(secrets.has(ID, 'token'), true)

  installed = false
  deletable = false
  assert.equal((await install()).ok, false)
  assert.equal(installed, false)
  deletable = true
  assert.equal((await install()).ok, true)
  assert.equal(secrets.has(ID, 'token'), false)
})
