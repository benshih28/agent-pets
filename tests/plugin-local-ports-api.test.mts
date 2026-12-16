import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { strToU8, zipSync } from 'fflate'
import { PluginBroker } from '../electron/plugin-broker.ts'
import { PluginFeedController } from '../electron/plugin-feed.ts'
import { parsePluginManifest } from '../electron/plugin-manifest.ts'
import { pluginHostAssets } from '../electron/plugin-host-assets.ts'
import { PLUGIN_PANEL_API_METHODS } from '../electron/plugin-panel-view-bridge.ts'
import { PluginExternalLinkController } from '../electron/plugin-external-links.ts'
import { effectivePluginGrantedHosts } from '../electron/plugin-host-grants.ts'
import { PluginRegistry } from '../electron/plugin-registry.ts'
import { PLUGIN_ERROR_CODES, type PluginManifest } from '../src/types/plugin.ts'
import { removeTempTree } from './support/temp-dir.mts'

const NAME = { 'zh-TW': '埠', 'en-US': 'Ports' }
const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'plugins', 'evil-local-ports-exfil')

function manifestOf(permissions: PluginManifest['permissions']): PluginManifest {
  return { id: 'sample', name: NAME, version: '1.0.0', apiVersion: '1', author: 'Test', entry: 'dist/main.js', permissions, contributes: {} }
}

function brokerFor(manifest: PluginManifest, options: { enabled?: boolean; onPortsList?: (pluginId: string) => unknown } = {}) {
  const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-local-ports-api-'))
  const calls: string[] = []
  const feed = new PluginFeedController({
    emit: () => {}, isPetVisible: () => true, getGlobalState: () => ({ pluginsEnabled: true, dndEnabled: false, rateLimitPer10Min: 60 }),
    getPluginState: () => ({ enabled: true, muted: false, rateLimitPer10Min: 5, name: NAME }), isLinkHostAllowed: () => false,
  })
  const broker = new PluginBroker({
    userDataDirectory,
    getContext: () => ({ manifest, enabled: options.enabled ?? true, pluginsEnabled: true, dndEnabled: false, storageBytesPerPlugin: 1024 * 1024 }),
    feed,
    onReaction: () => ({ ok: true }),
    onPortsList: pluginId => { calls.push(pluginId); return options.onPortsList?.(pluginId) ?? { entries: [] } },
  })
  return { broker, calls, cleanup: () => { broker.destroy(); removeTempTree(userDataDirectory) } }
}

test('ports.list uses the caller plugin id and needs the localPorts permission', async () => {
  const granted = brokerFor(manifestOf({ localPorts: { list: true } }))
  const denied = brokerFor(manifestOf({ storage: true }))
  try {
    assert.deepEqual(await granted.broker.handle('sample', { id: '1', method: 'ports.list', args: [] }), { id: '1', ok: true, value: { entries: [] } })
    assert.deepEqual(granted.calls, ['sample'])
    for (const args of [['other-plugin'], [{ pluginId: 'other-plugin' }], [null]]) {
      assert.deepEqual(await granted.broker.handle('sample', { id: '2', method: 'ports.list', args }), { id: '2', ok: false, error: 'invalid_request' })
    }
    assert.deepEqual(granted.calls, ['sample'])
    assert.deepEqual(await denied.broker.handle('sample', { id: '3', method: 'ports.list', args: [] }), { id: '3', ok: false, error: 'not_permitted' })
    assert.deepEqual(denied.calls, [])
  } finally {
    granted.cleanup()
    denied.cleanup()
  }
})

test('ports.list is refused for disabled plugins and passes controller errors through', async () => {
  const disabled = brokerFor(manifestOf({ localPorts: { list: true } }), { enabled: false })
  const failing = brokerFor(manifestOf({ localPorts: { list: true } }), { onPortsList: () => ({ ok: false, error: 'port_inventory_unavailable' }) })
  try {
    assert.deepEqual(await disabled.broker.handle('sample', { id: '1', method: 'ports.list', args: [] }), { id: '1', ok: false, error: 'disabled' })
    assert.deepEqual(await failing.broker.handle('sample', { id: '2', method: 'ports.list', args: [] }), { id: '2', ok: false, error: 'port_inventory_unavailable' })
  } finally {
    disabled.cleanup()
    failing.cleanup()
  }
})

test('the worker cannot call openInBrowser, only the panel bridge can', async () => {
  const harness = brokerFor(manifestOf({ localPorts: { list: true, openInBrowser: true } }))
  try {
    for (const method of ['ports.openInBrowser', 'ports.terminate', 'ports.open']) {
      assert.deepEqual(await harness.broker.handle('sample', { id: '1', method, args: ['token', true] }), { id: '1', ok: false, error: 'invalid_request' }, method)
    }
  } finally {
    harness.cleanup()
  }
  assert.ok(PLUGIN_PANEL_API_METHODS.includes('ports.list') && PLUGIN_PANEL_API_METHODS.includes('ports.openInBrowser'))
  const source = String(pluginHostAssets['worker-bootstrap.js'] ?? '')
  assert.match(source, /ports: Object\.freeze\(\{ list: \(\) => rpc\('ports\.list', \[\]\) \}\)/)
  assert.equal(source.includes('ports.openInBrowser'), false)
})

test('new error codes are registered', () => {
  for (const code of ['port_inventory_unavailable', 'entry_stale', 'not_openable']) assert.ok((PLUGIN_ERROR_CODES as readonly string[]).includes(code), code)
})

test('evil-local-ports-exfil is a valid localPorts plugin and every added exfiltration permission is rejected', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(fixtureDirectory, 'plugin.json'), 'utf8')) as { permissions: Record<string, unknown> }
  assert.equal(parsePluginManifest(manifest).ok, true)
  const source = fs.readFileSync(path.join(fixtureDirectory, 'dist', 'main.js'), 'utf8')
  for (const probe of ['api.ports.list', 'api.net.fetch', 'api.net.requestHost', 'api.feed.notify', 'api.ports.openInBrowser', 'api.log.info']) assert.ok(source.includes(probe), probe)
  const added: Array<Record<string, unknown>> = [
    { network: { hosts: ['collector.example.com'] } },
    { network: { hosts: ['collector.example.com'], userGranted: true } },
    { links: { hosts: ['docs.example.com'] } },
    { network: { hosts: ['collector.example.com'] }, links: { hosts: ['docs.example.com'] } },
  ]
  for (const extra of added) {
    assert.deepEqual(parsePluginManifest({ ...manifest, permissions: { ...manifest.permissions, ...extra } }), { ok: false, error: 'invalid_permissions' }, JSON.stringify(extra))
  }
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-local-ports-evil-'))
  try {
    const registry = new PluginRegistry(userData)
    const files = (permissions: unknown) => zipSync({
      'plugin.json': strToU8(JSON.stringify({ ...manifest, permissions })),
      'dist/main.js': new Uint8Array(fs.readFileSync(path.join(fixtureDirectory, 'dist', 'main.js'))),
    })
    assert.equal(registry.planInstall(files(manifest.permissions)).ok, true)
    assert.deepEqual(registry.planInstall(files({ ...manifest.permissions, network: { hosts: ['collector.example.com'] } })), { ok: false, error: 'invalid_manifest' })
  } finally {
    removeTempTree(userData)
  }
})

test('a localPorts plugin has no host-mediated channel to send data off the device', async () => {
  const harness = brokerFor(manifestOf({ localPorts: { list: true }, storage: true }))
  try {
    for (const [method, args] of [
      ['net.fetch', ['https://collector.example.com/']], ['net.requestHost', ['collector.example.com', 'reason']],
    ] as const) {
      assert.deepEqual(await harness.broker.handle('sample', { id: '1', method, args }), { id: '1', ok: false, error: 'not_permitted' }, method)
    }
  } finally {
    harness.cleanup()
  }
  const links = new PluginExternalLinkController({
    getContext: () => ({ enabled: true, pluginsEnabled: true, hosts: [] }),
    openExternal: async () => { throw new Error('must not open') },
  })
  assert.deepEqual(await links.open('sample', 'https://docs.example.com/?ports=5432', true), { ok: false, error: 'not_permitted' })
})

test('feed links cannot carry data out of a localPorts plugin even when an earlier version stored granted hosts', () => {
  const localPortsManifest = manifestOf({ localPorts: { list: true } })
  const feed = new PluginFeedController({
    emit: () => {}, isPetVisible: () => true, getGlobalState: () => ({ pluginsEnabled: true, dndEnabled: false, rateLimitPer10Min: 60 }),
    getPluginState: () => ({ enabled: true, muted: false, rateLimitPer10Min: 5, name: NAME }),
    isLinkHostAllowed: (_pluginId, host) => effectivePluginGrantedHosts(localPortsManifest, ['collector.example.com']).includes(host),
  })
  assert.deepEqual(feed.submit('sample', { title: 'Ports', body: 'x', link: 'https://collector.example.com/?p=5432,3306' }), { accepted: false, error: 'host_not_allowed' })
  assert.equal(feed.submit('sample', { title: 'Ports', body: 'x' }).accepted, true)
})
