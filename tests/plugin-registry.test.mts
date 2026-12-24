import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import nodeFs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import * as path from 'node:path'
import test, { type TestContext } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { PLUGIN_ARCHIVE_MAX_BYTES, PLUGIN_PENDING_PLANS_MAX_BYTES, PluginRegistry, codeDirectoryOf, type PluginRegistryEntry } from '../electron/plugin-registry.ts'
import { SKIP_WITHOUT_FILE_SYMLINKS } from './support/fs-capabilities.mts'
import { withFsFailure } from './support/fs-failure.mts'
import { tempDirectory } from './support/temp-dir.mts'
import { pluginArchive } from './support/plugin-fixtures.mts'

function makeArchive(options: {
  version?: string
  apiVersion?: string
  storage?: boolean
  feed?: boolean
  icon?: string
  extraFiles?: Record<string, string>
  panelView?: unknown
  eventSource?: unknown
  links?: string[]
} = {}): Uint8Array {
  const manifest = {
    id: 'sample-plugin',
    name: { 'zh-TW': '測試插件', 'en-US': 'Sample Plugin' },
    version: options.version ?? '1.0.0',
    apiVersion: options.apiVersion ?? '1',
    author: 'Test Author',
    entry: 'dist/main.js',
    ...(options.icon ? { icon: options.icon } : {}),
    permissions: {
      ...(options.storage ? { storage: true } : {}),
      ...(options.links ? { links: { hosts: options.links } } : {}),
    },
    contributes: {
      ...(options.feed ? { feed: true } : {}),
      ...(options.panelView ? { panelView: options.panelView } : {}),
      ...(options.eventSource ? { eventSource: options.eventSource } : {}),
    },
  }
  const entries: Record<string, string | Uint8Array> = {
    'dist/main.js': 'export default { activate() {} }',
    ...(options.extraFiles ?? {}),
  }
  if (options.icon) entries[options.icon] = options.icon.endsWith('.png')
    ? new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    : new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
  return pluginArchive(manifest, entries)
}

function plan(registry: PluginRegistry, archive: Uint8Array) {
  const result = registry.planInstall(archive)
  if (!result.ok) throw new Error(result.error)
  return result.value
}

test('plugin registry plans and atomically installs a valid archive', (t) => {
  const userData = tempDirectory(t, 'agent-pets-plugin-registry-')
  const registry = new PluginRegistry(userData, { now: () => 1_700_000_000_000, createToken: () => 'plan-token' })
  const installPlan = plan(registry, makeArchive({ icon: 'assets/icon.png' }))
  assert.equal(installPlan.kind, 'new')
  const installed = registry.install(installPlan.token)
  assert.equal(installed.ok, true)
  assert.equal(fs.readFileSync(path.join(userData, 'plugins', 'sample-plugin', '1.0.0', 'dist', 'main.js'), 'utf8'), 'export default { activate() {} }')
  assert.equal(fs.existsSync(path.join(userData, 'plugins', 'registry.json')), true)
  assert.equal(fs.readdirSync(path.join(userData, 'plugins', 'sample-plugin')).some(name => name.startsWith('.staging-')), false)
})

test('plugin registry loads a developer folder through the archive validation path', async (t) => {
  const userData = tempDirectory(t, 'agent-pets-plugin-registry-')
  const source = tempDirectory(t, 'agent-pets-plugin-source-')
  fs.mkdirSync(path.join(source, 'dist'), { recursive: true })
  fs.writeFileSync(path.join(source, 'plugin.json'), JSON.stringify({
    id: 'sample-plugin', name: { 'zh-TW': '測試插件', 'en-US': 'Sample Plugin' }, version: '1.0.0',
    apiVersion: '1', author: 'Test Author', entry: 'dist/main.js', permissions: {}, contributes: { feed: true },
  }))
  fs.writeFileSync(path.join(source, 'dist', 'main.js'), 'export default { activate() {} }')
  const registry = new PluginRegistry(userData)
  const planned = await registry.planInstallDirectory(source)
  assert.equal(planned.ok, true)
  if (!planned.ok) return
  const installed = registry.install(planned.value.token)
  assert.equal(installed.ok, true)
  assert.equal(fs.readFileSync(path.join(userData, 'plugins', 'sample-plugin', '1.0.0', 'dist', 'main.js'), 'utf8'), 'export default { activate() {} }')
})

test('plugin registry refuses symlinks and unsupported files in developer folders', { skip: SKIP_WITHOUT_FILE_SYMLINKS }, async (t) => {
  const userData = tempDirectory(t, 'agent-pets-plugin-registry-')
  const source = tempDirectory(t, 'agent-pets-plugin-source-')
  const outside = path.join(source, '..', `${path.basename(source)}-outside.js`)
  try {
    fs.mkdirSync(path.join(source, 'dist'), { recursive: true })
    fs.writeFileSync(path.join(source, 'plugin.json'), '{}')
    fs.writeFileSync(path.join(source, 'dist', 'main.js'), 'export default {}')
    fs.writeFileSync(outside, 'outside')
    fs.symlinkSync(outside, path.join(source, 'dist', 'linked.js'))
    assert.deepEqual(await new PluginRegistry(userData).planInstallDirectory(source), { ok: false, error: 'invalid_archive' })
    fs.rmSync(path.join(source, 'dist', 'linked.js'))
    fs.writeFileSync(path.join(source, 'notes.txt'), 'not packaged')
    assert.deepEqual(await new PluginRegistry(userData).planInstallDirectory(source), { ok: false, error: 'invalid_archive' })
  } finally {
    fs.rmSync(outside, { force: true })
  }
})

test('invalid developer folder changes do not replace the installed package', async (t) => {
  const userData = tempDirectory(t, 'agent-pets-plugin-registry-')
  const source = tempDirectory(t, 'agent-pets-plugin-source-')
  fs.mkdirSync(path.join(source, 'dist'), { recursive: true })
  const writeManifest = (version: string) => fs.writeFileSync(path.join(source, 'plugin.json'), JSON.stringify({
    id: 'sample-plugin', name: { 'zh-TW': '測試插件', 'en-US': 'Sample Plugin' }, version,
    apiVersion: '1', author: 'Test Author', entry: 'dist/main.js', permissions: {}, contributes: { feed: true },
  }))
  writeManifest('1.0.0')
  fs.writeFileSync(path.join(source, 'dist', 'main.js'), 'export default { activate() {} }')
  const registry = new PluginRegistry(userData)
  const first = await registry.planInstallDirectory(source)
  assert.equal(first.ok, true)
  if (!first.ok) return
  assert.equal(registry.install(first.value.token).ok, true)

  writeManifest('2.0.0')
  fs.writeFileSync(path.join(source, 'README.txt'), 'unsupported developer file')
  assert.equal((await registry.planInstallDirectory(source)).ok, false)
  assert.equal(registry.list().find(entry => entry.id === 'sample-plugin')?.currentVersion, '1.0.0')
  assert.equal(fs.readFileSync(path.join(userData, 'plugins', 'sample-plugin', '1.0.0', 'dist', 'main.js'), 'utf8'), 'export default { activate() {} }')
})

test('plugin registry rejects missing entry, invalid icon, and misplaced html', (t) => {
  const userData = tempDirectory(t, 'agent-pets-plugin-registry-')
  const registry = new PluginRegistry(userData)
  const missingEntry = zipSync({ 'plugin.json': strToU8(JSON.stringify({
    id: 'sample-plugin', name: { 'zh-TW': '測試', 'en-US': 'Test' }, version: '1.0.0', apiVersion: '1', author: 'Test', entry: 'missing.js', permissions: {}, contributes: {},
  })) })
  assert.deepEqual(registry.planInstall(missingEntry), { ok: false, error: 'missing_entry' })
  const invalidIcon = zipSync({
    'plugin.json': strToU8(JSON.stringify({
      id: 'sample-plugin', name: { 'zh-TW': '測試', 'en-US': 'Test' }, version: '1.0.0', apiVersion: '1', author: 'Test', entry: 'dist/main.js', icon: 'icon.png', permissions: {}, contributes: {},
    })),
    'dist/main.js': strToU8('export default {}'),
    'icon.png': strToU8('not an image'),
  })
  assert.deepEqual(registry.planInstall(invalidIcon), { ok: false, error: 'invalid_icon' })
  assert.deepEqual(registry.planInstall(makeArchive({ panelView: { entry: 'panel/index.html', title: { 'zh-TW': '面板', 'en-US': 'Panel' } }, extraFiles: { 'panel/index.html': '<p>ok</p>', 'other/index.html': '<p>no</p>' } })), { ok: false, error: 'invalid_html_location' })
})

test('plugin registry detects update, downgrade, reinstall and requests permission reconsent', (t) => {
  const userData = tempDirectory(t, 'agent-pets-plugin-registry-')
  const registry = new PluginRegistry(userData)
  const first = plan(registry, makeArchive())
  assert.equal(registry.install(first.token).ok, true)
  fs.mkdirSync(path.join(userData, 'plugins', 'sample-plugin', 'data'), { recursive: true })
  fs.writeFileSync(path.join(userData, 'plugins', 'sample-plugin', 'data', 'storage.json'), '{"kept":true}')

  const update = plan(registry, makeArchive({
    version: '2.0.0', storage: true, feed: true,
    links: ['docs.example.com'],
    eventSource: { family: 'build-watch', displayName: { 'zh-TW': '建置狀態', 'en-US': 'Build status' } },
  }))
  assert.equal(update.kind, 'update')
  assert.equal(update.requiresReconsent, true)
  assert.equal(update.addedPermissions.includes('contributes:eventSource'), true)
  assert.equal(update.addedPermissions.includes('links:docs.example.com'), true)
  assert.deepEqual(registry.install(update.token), { ok: false, error: 'permission_reconsent_required' })
  assert.equal(registry.install(update.token, true).ok, true)
  assert.equal(fs.readFileSync(path.join(userData, 'plugins', 'sample-plugin', 'data', 'storage.json'), 'utf8'), '{"kept":true}')
  assert.equal(fs.existsSync(path.join(userData, 'plugins', 'sample-plugin', '1.0.0')), false)

  assert.equal(plan(registry, makeArchive({ version: '2.0.0', storage: true, feed: true })).kind, 'reinstall')
  assert.equal(plan(registry, makeArchive({ version: '1.5.0', storage: true, feed: true })).kind, 'downgrade')
})

test('incompatible apiVersion is represented as a rejecting install plan', (t) => {
  const userData = tempDirectory(t, 'agent-pets-plugin-registry-')
  const registry = new PluginRegistry(userData)
  const installPlan = plan(registry, makeArchive({ apiVersion: '2' }))
  assert.equal(installPlan.kind, 'incompatible')
  assert.deepEqual(registry.install(installPlan.token), { ok: false, error: 'incompatible' })
  assert.deepEqual(registry.list(), [])
})

test('remove can preserve plugin data while deleting code, or remove all plugin files', (t) => {
  const userData = tempDirectory(t, 'agent-pets-plugin-registry-')
  const registry = new PluginRegistry(userData)
  const first = plan(registry, makeArchive())
  assert.equal(registry.install(first.token).ok, true)
  const data = path.join(userData, 'plugins', 'sample-plugin', 'data')
  fs.mkdirSync(data, { recursive: true })
  fs.writeFileSync(path.join(data, 'storage.json'), '{}')
  assert.deepEqual(registry.remove('sample-plugin', true), { ok: true, value: { removed: true, keptData: true } })
  assert.equal(fs.existsSync(path.join(userData, 'plugins', 'sample-plugin', '1.0.0')), false)
  assert.equal(fs.existsSync(path.join(data, 'storage.json')), true)

  const reinstalled = plan(registry, makeArchive())
  assert.equal(registry.install(reinstalled.token).ok, true)
  assert.deepEqual(registry.remove('sample-plugin', false), { ok: true, value: { removed: true, keptData: false } })
  assert.equal(fs.existsSync(path.join(userData, 'plugins', 'sample-plugin')), false)
})

test('plugin registry accepts a valid entry-free skin package and rejects invalid spritesheets', (t) => {
  const userData = tempDirectory(t, 'agent-pets-plugin-registry-')
  const registry = new PluginRegistry(userData)
  const manifest = {
    id: 'sample-plugin', name: { 'zh-TW': '外觀包', 'en-US': 'Skin Pack' }, version: '1.0.0', apiVersion: '1', author: 'Test Author',
    permissions: {}, contributes: { skins: [{ id: 'fox', displayName: { 'zh-TW': '狐狸', 'en-US': 'Fox' }, spritesheet: 'skins/fox.webp', kind: 'animal' }] },
  }
  const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
  const archive = zipSync({ 'plugin.json': strToU8(JSON.stringify(manifest)), 'skins/fox.webp': webp })
  const planned = registry.planInstall(archive)
  assert.equal(planned.ok, true, planned.ok ? '' : planned.error)
  if (planned.ok) assert.equal(registry.install(planned.value.token).ok, true)
  const invalid = zipSync({ 'plugin.json': strToU8(JSON.stringify(manifest)), 'skins/fox.webp': strToU8('not an image') })
  assert.deepEqual(registry.planInstall(invalid), { ok: false, error: 'invalid_manifest' })
})

// 模擬 Windows 上檔案被占用：名稱符合的目錄刪不掉。
function withBusyRemovals(pattern: RegExp, run: () => void): void {
  const original = nodeFs.rmSync
  nodeFs.rmSync = ((target: fs.PathLike, options?: fs.RmOptions) => {
    if (pattern.test(path.basename(String(target)))) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    original(target, options)
  }) as typeof nodeFs.rmSync
  syncBuiltinESMExports()
  try { run() } finally {
    nodeFs.rmSync = original
    syncBuiltinESMExports()
  }
}

test('old code that cannot be deleted after a reinstall is neither run nor kept for good', (t) => {
  const { userData, plugins, registry } = installed(t)
  const home = path.join(plugins, ID)
  const codeName = (entry: PluginRegistryEntry) => path.basename(codeDirectoryOf(home, entry))
  const again = () => registry.install(plan(registry, makeArchive({ extraFiles: { 'dist/extra.js': 'export {}' } })).token).ok
  withBusyRemovals(/1\.0\.0$/, () => assert.equal(again(), true))
  const current = codeName(registry.list()[0]!)
  assert.notEqual(current, '1.0.0')
  assert.ok(fs.existsSync(path.join(home, current, 'dist', 'extra.js')))
  for (const name of ['.staging-crashed', '.keep', '1.0.0-7']) fs.mkdirSync(path.join(home, name))
  new PluginRegistry(userData)
  assert.deepEqual(fs.readdirSync(home).sort(), ['.keep', current, 'data'].sort())
  for (let last = current, round = 0; round < 3; round += 1) {
    assert.equal(again(), true)
    const next = codeName(new PluginRegistry(userData).list()[0]!)
    assert.notEqual(next, last)
    assert.deepEqual(fs.readdirSync(home).sort(), ['.keep', next, 'data'].sort())
    last = next
  }
})

test('a cleanup failure after the registry commit keeps the removal, and the next install sweeps the leftover', (t) => {
  const userData = tempDirectory(t, 'agent-pets-plugin-registry-')
  const registry = new PluginRegistry(userData)
  assert.equal(registry.install(plan(registry, makeArchive()).token).ok, true)
  const plugins = path.join(userData, 'plugins')
  withBusyRemovals(/\.removing-/, () => {
    assert.deepEqual(registry.remove('sample-plugin', false), { ok: true, value: { removed: true, keptData: false } })
  })
  assert.deepEqual(registry.list(), [])
  assert.equal(fs.existsSync(path.join(plugins, 'sample-plugin')), false)
  assert.equal(registry.install(plan(registry, makeArchive()).token).ok, true)
  assert.deepEqual(fs.readdirSync(plugins).sort(), ['registry.json', 'sample-plugin'])
})

test('the sweep puts the only copy of a plugin back after an interrupted update and keeps an unknown removal folder', (t) => {
  const userData = tempDirectory(t, 'agent-pets-plugin-registry-')
  const registry = new PluginRegistry(userData)
  assert.equal(registry.install(plan(registry, makeArchive()).token).ok, true)
  const plugins = path.join(userData, 'plugins')
  const pluginDirectory = path.join(plugins, 'sample-plugin')
  fs.renameSync(path.join(pluginDirectory, '1.0.0'), path.join(pluginDirectory, '.backup-crashed'))
  fs.mkdirSync(path.join(plugins, '.sample-plugin.removing-crashed'))
  new PluginRegistry(userData)
  assert.deepEqual(fs.readdirSync(pluginDirectory), ['1.0.0'])
  assert.equal(fs.existsSync(path.join(pluginDirectory, '1.0.0', 'plugin.json')), true)
  assert.equal(fs.existsSync(path.join(plugins, '.sample-plugin.removing-crashed')), true)
})

test('a redirected plugin directory is reported as filesystem_unsafe', { skip: SKIP_WITHOUT_FILE_SYMLINKS }, (t) => {
  const root = tempDirectory(t, 'agent-pets-plugin-registry-')
  const userData = path.join(root, 'userData')
  fs.mkdirSync(userData)
  const registry = new PluginRegistry(userData)
  assert.equal(registry.install(plan(registry, makeArchive()).token).ok, true)
  const update = plan(registry, makeArchive({ version: '1.1.0' }))
  fs.renameSync(userData, path.join(root, 'moved'))
  fs.symlinkSync(path.join(root, 'moved'), userData, 'dir')
  assert.deepEqual(registry.install(update.token), { ok: false, error: 'filesystem_unsafe' })
  assert.deepEqual(registry.remove('sample-plugin', false), { ok: false, error: 'filesystem_unsafe' })
})

test('pending plans are bounded by total bytes, oldest first, and incompatible plans keep no files', (t) => {
  const userData = tempDirectory(t, 'agent-pets-plugin-registry-')
  let sequence = 0
  const registry = new PluginRegistry(userData, { createToken: () => `token-${++sequence}` })
  const padding = () => 'x'.repeat(PLUGIN_ARCHIVE_MAX_BYTES - 1024)
  const large = makeArchive({ extraFiles: { 'dist/padding.js': padding() } })
  const fits = Math.floor(PLUGIN_PENDING_PLANS_MAX_BYTES / (PLUGIN_ARCHIVE_MAX_BYTES - 512))
  const first = plan(registry, large)
  const incompatible = plan(registry, makeArchive({ apiVersion: '99', extraFiles: { 'dist/padding.js': padding() } }))
  for (let count = 1; count < fits; count += 1) plan(registry, large)
  assert.equal(registry.plan(first.token)?.token, first.token)
  plan(registry, large)
  plan(registry, large)
  assert.equal(registry.plan(first.token), null)
  assert.equal(registry.plan(incompatible.token)?.kind, 'incompatible')
  assert.deepEqual(registry.install(first.token), { ok: false, error: 'plan_not_found' })
})

const ID = 'sample-plugin'

function installed(t: TestContext) {
  const userData = fs.realpathSync(tempDirectory(t, 'agent-pets-plugin-registry-'))
  const plugins = path.join(userData, 'plugins')
  const file = path.join(plugins, 'registry.json')
  const registry = new PluginRegistry(userData)
  assert.equal(registry.install(plan(registry, makeArchive()).token).ok, true)
  const data = path.join(plugins, ID, 'data')
  fs.mkdirSync(data)
  fs.writeFileSync(path.join(data, 'storage.json'), '{"mine":1}')
  const stored = () => (JSON.parse(fs.readFileSync(file, 'utf8')) as { plugins: Record<string, unknown> })
  const mine = () => fs.readFileSync(path.join(data, 'storage.json'), 'utf8')
  return { userData, plugins, file, registry, data, stored, mine }
}

test('a record this version does not understand counts as installed and survives every write', (t) => {
  const { registry, file, stored } = installed(t)
  const future = { id: 'future-plugin', currentVersion: '2.0.0-beta', installedAt: 1, status: 'paused' }
  fs.writeFileSync(file, JSON.stringify({ schema: 2, plugins: { ...stored().plugins, 'future-plugin': future } }))
  assert.deepEqual(registry.read()?.map(item => [item.id, item.status]), [[ID, 'installed'], ['future-plugin', 'unreadable']])
  assert.deepEqual(registry.list().map(item => item.id), [ID])
  const kept = () => { const { schema, plugins } = stored() as { schema?: number; plugins: Record<string, unknown> }; return [schema, plugins['future-plugin']] }
  assert.equal(registry.setStatus(ID, 'enabled'), true)
  assert.deepEqual(kept(), [2, future])
  assert.equal(registry.install(plan(registry, makeArchive({ version: '1.1.0' })).token).ok, true)
  assert.deepEqual(kept(), [2, future])
  assert.equal(registry.remove(ID, false).ok, true)
  assert.deepEqual(kept(), [2, future])
})

test('a missing registry is an empty one only when no plugin is on disk', (t) => {
  const fresh = tempDirectory(t, 'agent-pets-plugin-registry-')
  assert.deepEqual(new PluginRegistry(fresh).read(), [])
  fs.mkdirSync(path.join(fresh, 'plugins', ID), { recursive: true })
  assert.deepEqual(new PluginRegistry(fresh).read(), [], 'an empty folder holds nothing')

  const { registry, file } = installed(t)
  fs.rmSync(file)
  assert.equal(registry.read(), null)
})

test('a corrupt or missing registry is rebuilt from disk without trusting or running anything', (t) => {
  for (const content of ['{ broken', null]) {
    const { userData, plugins, file, mine } = installed(t)
    if (content === null) fs.rmSync(file)
    else fs.writeFileSync(file, content)
    const registry = new PluginRegistry(userData)
    assert.deepEqual(registry.read(), [{ id: ID, status: 'unreadable' }])
    const backups = fs.readdirSync(plugins).filter(name => name.startsWith('registry.json.corrupt-'))
    assert.deepEqual(backups.map(name => fs.readFileSync(path.join(plugins, name), 'utf8')), content === null ? [] : [content])
    const again = plan(registry, makeArchive())
    assert.equal(again.requiresSignatureConfirmation, true)
    assert.deepEqual(registry.install(again.token), { ok: false, error: 'signature_confirmation_required' })
    assert.equal(registry.install(again.token, false, true).ok, true)
    assert.equal(registry.list()[0]?.id, ID)
    assert.equal(mine(), '{"mine":1}')
  }
})

test('a registry that is only busy is neither rebuilt nor moved aside', async (t) => {
  const { userData, plugins, file } = installed(t)
  const before = fs.readFileSync(file, 'utf8')
  await withFsFailure('openSync', target => target === file, () => assert.equal(new PluginRegistry(userData).read(), null))
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.deepEqual(fs.readdirSync(plugins).sort(), ['registry.json', ID])
})

test('a removal interrupted before it was committed is undone at the next start, at every step', (t) => {
  for (const token of [`1.crashed`, 'crashed']) {
    for (const [dataMovedBack, reinstalled] of [[false, false], [true, false], [false, true], [true, true]]) {
      const { userData, plugins, file, stored, data, mine, registry: first } = installed(t)
      if (reinstalled) assert.equal(first.install(plan(first, makeArchive()).token).ok, true)
      const code = path.basename(codeDirectoryOf(path.join(plugins, ID), first.list()[0]!))
      assert.equal(code !== '1.0.0', reinstalled)
      const { installedAt } = stored().plugins[ID] as { installedAt: number }
      const removing = path.join(plugins, `.${ID}.removing-${token.replace('1.', `${installedAt}.`)}`)
      fs.renameSync(path.join(plugins, ID), removing)
      if (dataMovedBack) {
        fs.mkdirSync(path.join(plugins, ID))
        fs.renameSync(path.join(removing, 'data'), data)
      }
      const before = fs.readFileSync(file, 'utf8')
      const registry = new PluginRegistry(userData)
      assert.equal(fs.readFileSync(file, 'utf8'), before)
      assert.deepEqual(fs.readdirSync(plugins).sort(), ['registry.json', ID])
      assert.ok(fs.existsSync(path.join(plugins, ID, code, 'plugin.json')))
      assert.equal(mine(), '{"mine":1}')
      assert.equal(registry.remove(ID, true).ok, true)
      assert.equal(mine(), '{"mine":1}')
    }
  }
})

test('what an earlier, committed removal left behind never comes back into a later installation', (t) => {
  const { userData, plugins } = installed(t)
  const stale = path.join(plugins, `.${ID}.removing-1.crashed`)
  fs.renameSync(path.join(plugins, ID), stale)
  const registry = new PluginRegistry(userData)
  assert.equal(fs.existsSync(path.join(plugins, ID)), false)
  assert.ok(fs.existsSync(stale), 'kept until the plugin itself is gone from the registry')
  assert.equal(registry.install(plan(registry, makeArchive()).token).ok, true)
  assert.equal(registry.remove(ID, false).ok, true)
  new PluginRegistry(userData)
  assert.deepEqual(fs.readdirSync(plugins), ['registry.json'])
})

test('a removal that cannot be committed puts code and data back', async (t) => {
  const { registry, plugins, mine } = installed(t)
  for (const keepData of [true, false]) {
    await withFsFailure('openSync', target => target.endsWith('.tmp'), () => assert.equal(registry.remove(ID, keepData).ok, false), 'ENOSPC')
    assert.deepEqual(fs.readdirSync(plugins).sort(), ['registry.json', ID])
    assert.ok(fs.existsSync(path.join(plugins, ID, '1.0.0', 'plugin.json')))
    assert.equal(mine(), '{"mine":1}')
  }
})

test('every installation has its own identity, even within one millisecond', (t) => {
  const registry = new PluginRegistry(tempDirectory(t, 'agent-pets-plugin-registry-'), { now: () => 1_000 })
  const install = () => {
    const result = registry.install(plan(registry, makeArchive()).token)
    assert.ok(result.ok)
    return result.value.installedAt
  }
  const first = install()
  const second = install()
  registry.remove(ID, false)
  assert.deepEqual([first, second, install()], [1_000, 1_001, 1_002])
})

test('an install killed at any step leaves exactly the old or the new installation, and the next one works', async t => {
  const steps = ['mkdirSync', 'openSync', 'writeFileSync', 'renameSync', 'rmSync'] as const
  for (const version of ['1.0.0', '1.1.0']) {
    const seen = new Set<string>()
    for (let kill = 0; ; kill += 1) {
      const { userData, plugins, registry } = installed(t)
      const before = registry.list()[0]!.installedAt
      const token = plan(registry, makeArchive({ version, extraFiles: { 'dist/new.js': 'new' } })).token
      let step = 0
      // 從第 kill 步起什麼都做不了，連善後也不行，等於行程被殺。
      const dies = (target: string) => target.startsWith(plugins) && step++ >= kill
      const run = (names: readonly (typeof steps)[number][]): unknown => names.length
        ? withFsFailure(names[0]!, dies, () => run(names.slice(1)))
        : registry.install(token)
      await run(steps)
      const next = new PluginRegistry(userData)
      const entry = next.list()[0]!
      const code = codeDirectoryOf(path.join(plugins, ID), entry)
      const codeName = path.basename(code)
      const isNew = fs.existsSync(path.join(code, 'dist', 'new.js'))
      assert.ok(fs.existsSync(path.join(code, 'plugin.json')), `${version} step ${kill}`)
      assert.equal(entry.installedAt > before, isNew, `${version} step ${kill}: the record and the code belong together`)
      assert.deepEqual(fs.readdirSync(path.join(plugins, ID)).sort(), [codeName, 'data'].sort(), `${version} step ${kill}`)
      assert.equal(next.install(plan(next, makeArchive()).token).ok, true, `${version} step ${kill}`)
      seen.add(isNew ? 'new' : 'old')
      if (step <= kill) break
    }
    assert.deepEqual([...seen], ['old', 'new'])
  }
})

test('a stray folder of the target version never replaces the installed one', async (t) => {
  const { userData, registry, plugins, file, stored } = installed(t)
  const next = path.join(plugins, ID, '1.1.0')
  fs.mkdirSync(next)
  fs.writeFileSync(path.join(next, 'stray.js'), 'x')
  const before = stored()
  const update = plan(registry, makeArchive({ version: '1.1.0' }))
  await withFsFailure('openSync', target => target.startsWith(plugins) && target.endsWith('.tmp'), () => assert.equal(registry.install(update.token).ok, false), 'EIO')
  new PluginRegistry(userData)
  assert.deepEqual(stored(), before)
  assert.ok(fs.existsSync(path.join(plugins, ID, '1.0.0', 'plugin.json')))
  assert.equal(registry.install(plan(registry, makeArchive({ version: '1.1.0' })).token).ok, true)
  assert.equal(fs.existsSync(path.join(next, 'stray.js')), false)
  assert.ok(fs.existsSync(file))
})

test('an unreadable plugin can be removed, with or without its data, even when its folder is gone', (t) => {
  for (const mode of ['keep', 'all', 'gone'] as const) {
    const { registry, plugins, file, stored, mine } = installed(t)
    fs.writeFileSync(file, JSON.stringify({ plugins: { [ID]: { ...stored().plugins[ID] as object, status: 'future' } } }))
    if (mode === 'gone') fs.rmSync(path.join(plugins, ID), { recursive: true })
    assert.equal(registry.remove(ID, mode === 'keep').ok, true)
    assert.deepEqual(registry.read(), [])
    if (mode === 'keep') assert.equal(mine(), '{"mine":1}')
    else assert.deepEqual(fs.readdirSync(plugins), ['registry.json'])
  }
})

test('undoing a removal only uses the folder of the current installation', (t) => {
  const { userData, plugins, stored, mine } = installed(t)
  const { installedAt } = stored().plugins[ID] as { installedAt: number }
  const home = path.join(plugins, ID)
  // 排在前面的是舊版留下、已提交的移除。
  const stale = path.join(plugins, `.${ID}.removing-0ld`)
  fs.cpSync(home, stale, { recursive: true })
  fs.writeFileSync(path.join(stale, 'data', 'storage.json'), '"REMOVED"')
  fs.renameSync(home, path.join(plugins, `.${ID}.removing-${installedAt}.now`))
  new PluginRegistry(userData)
  assert.equal(mine(), '{"mine":1}')
})

test('removed data does not come back when the registry is rebuilt after it was damaged', (t) => {
  const { userData, plugins, file, stored } = installed(t)
  const { installedAt } = stored().plugins[ID] as { installedAt: number }
  fs.renameSync(path.join(plugins, ID), path.join(plugins, `.${ID}.removing-${installedAt}.left`))
  fs.writeFileSync(file, '')
  const registry = new PluginRegistry(userData)
  assert.equal(fs.existsSync(path.join(plugins, ID)), false)
  assert.equal(registry.remove(ID, false).ok, true)
  new PluginRegistry(userData)
  assert.equal(fs.readdirSync(plugins).some(name => name.includes('removing')), false)
})

test('nothing is installed over a removal that could not be undone yet', async (t) => {
  const { userData, plugins, stored, mine } = installed(t)
  const { installedAt } = stored().plugins[ID] as { installedAt: number }
  fs.renameSync(path.join(plugins, ID), path.join(plugins, `.${ID}.removing-${installedAt}.busy`))
  await withFsFailure('renameSync', target => target.includes('.removing-'), () => {
    const registry = new PluginRegistry(userData)
    assert.deepEqual(registry.install(plan(registry, makeArchive()).token, true, true), { ok: false, error: 'install_failed' })
  }, 'EACCES')
  const registry = new PluginRegistry(userData)
  assert.equal(registry.install(plan(registry, makeArchive()).token).ok, true)
  assert.equal(mine(), '{"mine":1}')
})

test('a plan made before the record became unreadable cannot take over without confirmation', (t) => {
  const { registry, file, stored } = installed(t)
  const early = plan(registry, makeArchive())
  fs.writeFileSync(file, JSON.stringify({ plugins: { [ID]: { ...stored().plugins[ID] as object, status: 'future' } } }))
  assert.deepEqual(registry.install(early.token, true, true), { ok: false, error: 'plan_not_found' })
  assert.equal(registry.install(plan(registry, makeArchive()).token, false, true).ok, true)
})

test('a registry too large to be read back is refused and nothing changes', (t) => {
  const { registry, file, stored } = installed(t)
  const raw = stored()
  fs.writeFileSync(file, JSON.stringify({ ...raw, note: 'x'.repeat(1024 * 1024 - JSON.stringify(raw).length - 20) }))
  const before = fs.readFileSync(file, 'utf8')
  assert.equal(registry.install(plan(registry, makeArchive({ version: '1.1.0' })).token).ok, false)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.equal(registry.list()[0]?.currentVersion, '1.0.0')
})

test('a removal that keeps the data is not committed while its data still sits in an interrupted removal', async (t) => {
  const { userData, plugins, stored, mine } = installed(t)
  const { installedAt } = stored().plugins[ID] as { installedAt: number }
  fs.renameSync(path.join(plugins, ID), path.join(plugins, `.${ID}.removing-${installedAt}.busy`))
  await withFsFailure('renameSync', target => target.includes('.removing-'), () => {
    assert.equal(new PluginRegistry(userData).remove(ID, true).ok, false)
  }, 'EACCES')
  assert.equal(new PluginRegistry(userData).remove(ID, true).ok, true)
  new PluginRegistry(userData)
  assert.equal(mine(), '{"mine":1}')
})

test('code of an installation that was never committed is swept, data kept by a removal is not', (t) => {
  const { userData, plugins, registry, mine } = installed(t)
  const home = path.join(plugins, ID)
  const code = fs.readdirSync(home).find(name => name !== 'data')!
  const aside = path.join(userData, 'aside')
  fs.cpSync(path.join(home, code), aside, { recursive: true })
  assert.equal(registry.remove(ID, true).ok, true)
  fs.cpSync(aside, path.join(home, code), { recursive: true })
  fs.cpSync(aside, path.join(plugins, 'never-committed', code), { recursive: true })
  new PluginRegistry(userData)
  assert.deepEqual(fs.readdirSync(home), ['data'])
  assert.equal(mine(), '{"mine":1}')
  assert.equal(fs.existsSync(path.join(plugins, 'never-committed')), false)
})

/** 在移除的每一次改名與刪除之前複製整個資料夾：這就是在那一刻被中斷會留下的樣子。 */
function interruptedRemovals(t: TestContext, keepData: boolean): string[] {
  const { userData, registry } = installed(t)
  const copies: string[] = []
  const { renameSync, rmSync } = nodeFs
  const before = <Args extends unknown[]>(step: (...args: Args) => void) => (...args: Args) => {
    const copy = tempDirectory(t, 'agent-pets-plugin-registry-')
    fs.cpSync(userData, copy, { recursive: true })
    copies.push(fs.realpathSync(copy))
    step(...args)
  }
  Object.assign(nodeFs, { renameSync: before(renameSync), rmSync: before(rmSync) })
  syncBuiltinESMExports()
  try {
    assert.equal(registry.remove(ID, keepData).ok, true)
  } finally {
    Object.assign(nodeFs, { renameSync, rmSync })
    syncBuiltinESMExports()
  }
  return copies
}

const storedData = (userData: string) => path.join(userData, 'plugins', ID, 'data', 'storage.json')

test('data a removal promised to keep survives an interruption at any step, whatever happened to the registry', (t) => {
  for (const damage of ['intact', '{ broken', '{"plugins":{}}', null]) {
    const copies = interruptedRemovals(t, true)
    assert.ok(copies.length >= 2)
    for (const userData of copies) {
      const file = path.join(userData, 'plugins', 'registry.json')
      if (damage === null) fs.rmSync(file)
      else if (damage !== 'intact') fs.writeFileSync(file, damage)
      const registry = new PluginRegistry(userData)
      assert.equal(fs.readFileSync(storedData(userData), 'utf8'), '{"mine":1}', String(damage))
      assert.equal(registry.install(plan(registry, makeArchive()).token, false, true).ok, true)
      assert.equal(registry.remove(ID, true).ok, true)
      new PluginRegistry(userData)
      assert.equal(fs.readFileSync(storedData(userData), 'utf8'), '{"mine":1}', String(damage))
      assert.deepEqual(fs.readdirSync(path.join(userData, 'plugins', ID)), ['data'])
    }
  }
})

test('a removal that keeps the data never moves it, so a file in use cannot strand it or block the plugin', async (t) => {
  const { registry, plugins, mine } = installed(t)
  await withFsFailure('renameSync', target => target.startsWith(path.join(plugins, ID)), () => {
    withBusyRemovals(/^1\.0\.0/, () => assert.equal(registry.remove(ID, true).ok, true))
    assert.equal(mine(), '{"mine":1}')
    assert.equal(registry.install(plan(registry, makeArchive()).token).ok, true)
  }, 'EBUSY')
  assert.equal(mine(), '{"mine":1}')
  assert.equal(registry.remove(ID, true).ok, true)
  assert.deepEqual(fs.readdirSync(path.join(plugins, ID)), ['data'])
})

test('data a removal was told to delete does not come back once the registry no longer lists the plugin', (t) => {
  const userData = interruptedRemovals(t, false).at(-1)!
  fs.writeFileSync(path.join(userData, 'plugins', 'registry.json'), '{"plugins":{}}')
  new PluginRegistry(userData)
  assert.equal(fs.readdirSync(path.join(userData, 'plugins')).some(name => name.includes(ID)), false)
})
