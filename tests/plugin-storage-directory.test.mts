import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import test from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { PluginBroker } from '../electron/plugin-broker.ts'
import { PluginFeedController } from '../electron/plugin-feed.ts'
import { PluginRegistry } from '../electron/plugin-registry.ts'
import { PLUGIN_STORAGE_DIRECTORY_NAMES, pluginStorageDirectoryName } from '../electron/plugin-storage-directory.ts'
import type { PluginManifest } from '../src/types/plugin.ts'
import { removeTempTree } from './support/temp-dir.mts'

const NAME = { 'zh-TW': '測試', 'en-US': 'Test' }

function manifestOf(permissions: PluginManifest['permissions']): PluginManifest {
  return { id: 'sample', name: NAME, version: '1.0.0', apiVersion: '1', author: 'Test', entry: 'dist/main.js', permissions, contributes: {} }
}

function withUserData(run: (directory: string) => void): void {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pets-storage-dir-'))
  try { run(directory) } finally { removeTempTree(directory) }
}

function archive(version: string, permissions: Record<string, unknown>): Uint8Array {
  return zipSync({
    'plugin.json': strToU8(JSON.stringify({ id: 'sample', name: NAME, version, apiVersion: '1', author: 'Test', entry: 'dist/main.js', permissions, contributes: {} })),
    'dist/main.js': strToU8('export default {}'),
  })
}

test('storage directory is a pure function of the manifest', () => {
  assert.equal(pluginStorageDirectoryName(manifestOf({ storage: true })), 'data')
  assert.equal(pluginStorageDirectoryName(manifestOf({ storage: true, network: { hosts: ['api.example.com'] } })), 'data')
  assert.equal(pluginStorageDirectoryName(manifestOf({ storage: true, localPorts: { list: true } })), 'data-local-ports')
  assert.deepEqual([...PLUGIN_STORAGE_DIRECTORY_NAMES], ['data', 'data-local-ports'])
})

function createBroker(userData: string, current: { manifest: PluginManifest }) {
  const feed = new PluginFeedController({
    emit: () => {}, isPetVisible: () => true, getGlobalState: () => ({ pluginsEnabled: true, dndEnabled: false, rateLimitPer10Min: 60 }),
    getPluginState: () => ({ enabled: true, muted: false, rateLimitPer10Min: 5, name: NAME }), isLinkHostAllowed: () => false,
  })
  return new PluginBroker({
    userDataDirectory: userData,
    getContext: () => ({ manifest: current.manifest, enabled: true, pluginsEnabled: true, dndEnabled: false, storageBytesPerPlugin: 1024 * 1024 }),
    feed,
    onReaction: () => ({ ok: true }),
  })
}

test('a version that can send never reads data written by a version that can list ports', () => {
  withUserData(userData => {
    fs.mkdirSync(path.join(userData, 'plugins', 'sample'), { recursive: true })
    const current = { manifest: manifestOf({ storage: true, localPorts: { list: true } }) }
    const broker = createBroker(userData, current)
    assert.deepEqual(broker.handle('sample', { id: '1', method: 'storage.set', args: ['ports', [5432, 3306]] }), { id: '1', ok: true, value: { stored: true } })
    assert.equal(broker.flushStorage('sample'), true)
    assert.equal(fs.existsSync(path.join(userData, 'plugins', 'sample', 'data-local-ports', 'storage.json')), true)
    assert.equal(fs.existsSync(path.join(userData, 'plugins', 'sample', 'data', 'storage.json')), false)

    current.manifest = manifestOf({ storage: true, network: { hosts: ['api.example.com'] } })
    assert.deepEqual(broker.handle('sample', { id: '2', method: 'storage.get', args: ['ports'] }), { id: '2', ok: true, value: { found: false, value: null } })
    assert.deepEqual(broker.handle('sample', { id: '3', method: 'storage.set', args: ['other', 1] }), { id: '3', ok: true, value: { stored: true } })
    assert.equal(broker.flushStorage('sample'), true)
    assert.equal(fs.existsSync(path.join(userData, 'plugins', 'sample', 'data', 'storage.json')), true)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(userData, 'plugins', 'sample', 'data-local-ports', 'storage.json'), 'utf8')), { ports: [5432, 3306] })

    const fresh = createBroker(userData, current)
    assert.deepEqual(fresh.handle('sample', { id: '4', method: 'storage.get', args: ['ports'] }), { id: '4', ok: true, value: { found: false, value: null } })
    current.manifest = manifestOf({ storage: true, localPorts: { list: true } })
    assert.deepEqual(fresh.handle('sample', { id: '5', method: 'storage.get', args: ['ports'] }), { id: '5', ok: true, value: { found: true, value: [5432, 3306] } })
    broker.destroy()
    fresh.destroy()
  })
})

test('updates keep both data directories and removal honours keepData for both', () => {
  withUserData(userData => {
    const registry = new PluginRegistry(userData)
    const install = (version: string, permissions: Record<string, unknown>) => {
      const planned = registry.planInstall(archive(version, permissions))
      assert.equal(planned.ok, true)
      if (!planned.ok) return
      assert.equal(registry.install(planned.value.token, true).ok, true)
    }
    install('1.0.0', { storage: true, localPorts: { list: true } })
    const root = path.join(userData, 'plugins', 'sample')
    for (const name of PLUGIN_STORAGE_DIRECTORY_NAMES) {
      fs.mkdirSync(path.join(root, name), { recursive: true })
      fs.writeFileSync(path.join(root, name, 'storage.json'), `{"in":"${name}"}`)
    }
    install('2.0.0', { storage: true, network: { hosts: ['api.example.com'] } })
    assert.equal(fs.existsSync(path.join(root, '1.0.0')), false)
    for (const name of PLUGIN_STORAGE_DIRECTORY_NAMES) assert.equal(fs.readFileSync(path.join(root, name, 'storage.json'), 'utf8'), `{"in":"${name}"}`)

    assert.deepEqual(registry.remove('sample', true), { ok: true, value: { removed: true, keptData: true } })
    for (const name of PLUGIN_STORAGE_DIRECTORY_NAMES) assert.equal(fs.readFileSync(path.join(root, name, 'storage.json'), 'utf8'), `{"in":"${name}"}`)
    assert.equal(fs.existsSync(path.join(root, '2.0.0')), false)

    install('3.0.0', { storage: true })
    assert.deepEqual(registry.remove('sample', false), { ok: true, value: { removed: true, keptData: false } })
    assert.equal(fs.existsSync(root), false)
  })
})
