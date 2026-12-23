// 每個自己保存設定或紀錄的地方：讀不到不等於沒有，不能拿預設值蓋掉。
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { registerHooks } from 'node:module'
import * as path from 'node:path'
import test, { type TestContext } from 'node:test'
import { AppUpdateStore } from '../electron/app-update-store.ts'
import { DesktopPreferencesStore, type LoginItemAdapter } from '../electron/desktop-preferences.ts'
import { PANEL_THEME_STORE_FILENAME, PanelThemeStore } from '../electron/panel-theme-store.ts'
import { appendPermissionAudit, readPermissionAudit, trimPermissionAuditOnStartup } from '../electron/permission-audit.ts'
import { PLUGIN_PREFERENCES_FILENAME, PluginPreferencesStore } from '../electron/plugin-preferences.ts'
import { ProjectMcpRegistryStore } from '../electron/project-mcp-registry.ts'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import { withFsFailure } from './support/fs-failure.mts'
import { invalid } from './support/invalid.mts'
import { tempDirectory } from './support/temp-dir.mts'

registerHooks({
  resolve: (specifier, context, next) => specifier === 'electron'
    ? { url: 'data:text/javascript,export class Notification { static isSupported() { return false } }', shortCircuit: true }
    : next(specifier, context),
})
const { DesktopNotificationService } = await import('../electron/desktop-notifications.ts')

const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as unknown
const backups = (file: string) => fs.readdirSync(path.dirname(file)).filter(name => name.startsWith(`${path.basename(file)}.corrupt-`))
const file = (t: TestContext, name: string) => path.join(tempDirectory(t, 'read-failures-'), name)

const loginItem: LoginItemAdapter = { supported: false, getStatus: () => 'unsupported', setLaunchAtStartup: () => 'unsupported' }

test('desktop preferences survive a file that is busy at startup', async t => {
  const target = file(t, 'desktop-preferences.json')
  const open = () => new DesktopPreferencesStore(target, loginItem)
  open().update({ presentationMcpEnabled: false, soundVolume: 30 })
  const store = open()
  await withFsFailure('openSync', name => name === target, () => {
    store.get()
    store.setVisibilityCapabilities(store.get().visibilityCapabilities)
    store.initializeLegacySound(true)
    assert.throws(() => store.update({ dndEnabled: true }))
    assert.equal(store.get().dndEnabled, false, 'a refused change is not shown as applied')
  })
  assert.equal(store.get().presentationMcpEnabled, false)
  const next = store.update({ dndEnabled: true })
  assert.deepEqual([next.presentationMcpEnabled, next.soundVolume, next.dndEnabled], [false, 30, true])
  assert.deepEqual([open().get().presentationMcpEnabled, backups(target)], [false, []])
})

test('one invalid desktop preference resets only itself; a truncated file is backed up first', t => {
  const target = file(t, 'desktop-preferences.json')
  const open = () => new DesktopPreferencesStore(target, loginItem)
  fs.writeFileSync(target, JSON.stringify({ presentationMcpEnabled: false, soundVolume: 900 }))
  const partial = open().update({ dndEnabled: true })
  assert.deepEqual([partial.presentationMcpEnabled, partial.soundVolume <= 100], [false, true])
  assert.equal(backups(target).length, 1)
  fs.writeFileSync(target, '{"presentationMcpEnabled": fal')
  open().update({ dndEnabled: false })
  assert.equal(backups(target).length, 2)
})

test('a desktop preference that could not be saved still applies until the app closes', async t => {
  const target = file(t, 'desktop-preferences.json')
  const store = new DesktopPreferencesStore(target, loginItem)
  store.update({ presentationMcpEnabled: false })
  await withFsFailure('openSync', name => name.endsWith('.tmp'), () => assert.throws(() => store.update({ dndEnabled: true })), 'ENOSPC')
  assert.deepEqual([store.get().dndEnabled, store.get().presentationMcpEnabled], [true, false])
})

test('app update state survives a busy file and backs up a corrupt one', async t => {
  const target = file(t, 'app-update.json')
  const open = () => new AppUpdateStore(path.dirname(target))
  open().update({ enabled: true })
  const store = open()
  await withFsFailure('openSync', name => name === target, () => assert.throws(() => store.update({ lastCheckedAt: 5 })))
  assert.equal(store.update({ lastCheckedAt: 5 }).enabled, true)
  for (const [index, content] of ['{', '[]'].entries()) {
    fs.writeFileSync(target, content)
    open().update({ lastCheckedAt: 6 })
    assert.equal(backups(target).length, index + 1)
  }
})

test('the notification log keeps earlier and unsaved records when the file is busy', async t => {
  const target = file(t, 'notifications.json')
  const old = { at: 1, kind: 'summary', outcome: 'shown', count: 1 }
  fs.writeFileSync(target, JSON.stringify([old]))
  const service = new DesktopNotificationService({
    logFilePath: target,
    getPreferences: () => ({ notificationsEnabled: true, dndEnabled: false }) as DesktopPreferences,
    isAppFocused: () => false,
    onNotificationClick: () => {},
    onAttentionChanged: () => {},
  })
  service.showDndSummary(1)
  await withFsFailure('openSync', name => name === target, () => service.destroy())
  assert.deepEqual(read(target), [old])
  service.showDndSummary(2)
  service.destroy()
  assert.deepEqual((read(target) as Array<{ outcome: string }>).map(record => record.outcome), ['shown', 'unsupported', 'unsupported'])
})

test('trimming the permission audit keeps the file when it cannot be read, and lines it does not understand', async t => {
  const target = file(t, 'permission-audit.jsonl')
  const record = { requestId: 'r', adapterId: 'a', agentId: 'a', sessionId: 's', generation: 1, receivedAt: 1, resolvedAt: 2, status: 'denied', terminalReason: 'delivered', action: 'x'.repeat(80) } as const
  for (let index = 0; index < 90; index += 1) appendPermissionAudit(target, record)
  const lines = Array.from({ length: 1_000 }, () => JSON.stringify(record))
  fs.writeFileSync(target, `${lines.join('\n')}\n`)
  const before = fs.readFileSync(target, 'utf8')
  await withFsFailure('openSync', name => name === target, () => trimPermissionAuditOnStartup(target))
  assert.equal(fs.readFileSync(target, 'utf8'), before)

  fs.appendFileSync(target, 'not json\n')
  trimPermissionAuditOnStartup(target)
  assert.equal(fs.readFileSync(target, 'utf8').trimEnd().split('\n').at(-1), 'not json')
  assert.equal(readPermissionAudit(target).length, 499)
})

test('the project MCP list survives a busy file and keeps entries it does not understand', async t => {
  const target = file(t, 'project-mcp.json')
  const project = path.dirname(target)
  const options = { nodeExecutable: path.join(project, 'node'), bridgePath: path.join(project, 'bridge.mjs') }
  const future = { projectPath: { uri: 'future' } }
  const entry = { projectPath: project, registeredAt: 'then', lastCheckedAt: 'then' }
  fs.writeFileSync(target, JSON.stringify([future, entry]))
  const store = new ProjectMcpRegistryStore(target)
  assert.equal(store.has(project), true)
  await withFsFailure('openSync', name => name === target, () => {
    assert.throws(() => store.list(options), /EBUSY/)
    assert.throws(() => store.register(path.join(project, 'other')), /EBUSY/)
    assert.equal(store.has(project), true, 'a failed read does not turn a tracked project into an unknown one')
  })
  assert.deepEqual(backups(target), [])
  store.register(path.join(project, 'other'))
  assert.equal(store.forget(project), true)
  const saved = read(target) as Array<{ projectPath: unknown }>
  assert.deepEqual(saved.map(item => item.projectPath), [path.join(project, 'other'), future.projectPath])
})

test('one invalid field of a plugin preference resets only that field', t => {
  const target = file(t, PLUGIN_PREFERENCES_FILENAME)
  const good = { enabled: true, muted: true, rateLimitPer10Min: 12, targetPetId: 'default', grantedHosts: ['a.example.com'] }
  const defaults = new PluginPreferencesStore(path.dirname(target)).getPlugin('any')
  const broken = { muted: 'yes', rateLimitPer10Min: 9_999, targetPetId: 5, grantedHosts: ['not a host'] }
  fs.writeFileSync(target, JSON.stringify({
    pluginsEnabled: true,
    plugins: Object.fromEntries(Object.entries(broken).map(([key, value]) => [key.toLowerCase(), { ...good, [key]: value }])),
  }))
  const store = new PluginPreferencesStore(path.dirname(target))
  for (const key of Object.keys(broken) as Array<keyof typeof broken>) {
    assert.deepEqual(store.getPlugin(key.toLowerCase()), { ...good, [key]: defaults[key] }, key)
  }
  store.updateGlobal({ developerMode: true })
  assert.equal(backups(target).length, 1)
  assert.equal(new PluginPreferencesStore(path.dirname(target)).getPlugin('muted').enabled, true)
})

test('plugin preferences survive a file that is busy at startup', async t => {
  const target = file(t, PLUGIN_PREFERENCES_FILENAME)
  const open = () => new PluginPreferencesStore(path.dirname(target))
  open().updatePlugin('sample', { enabled: true })
  const store = open()
  await withFsFailure('openSync', name => name === target, () => assert.throws(() => store.updateGlobal({ pluginsEnabled: true })))
  store.updateGlobal({ pluginsEnabled: true })
  assert.equal(open().getPlugin('sample').enabled, true)
})

test('a theme store with an entry it does not understand may miss references', t => {
  const target = file(t, PANEL_THEME_STORE_FILENAME)
  const open = () => new PanelThemeStore(path.dirname(target))
  for (const [userImages, slots] of [[{ pack: { aurora: { light: { file: 'future' } } } }, {}], [{ pack: { aurora: { sepia: {} } } }, {}], [{}, { light: 'future' }]]) {
    fs.writeFileSync(target, JSON.stringify(invalid({ version: 1, slots, userImages })))
    assert.equal(open().mayMissReferences(), true)
  }
  open().setSlot('dark', { pluginId: 'pack', themeId: 'aurora' })
  assert.equal(open().mayMissReferences(), true)
  assert.equal(backups(target).length, 1)
})

test('the project MCP list reads back at its project limit, and never answers "not tracked" without having read', async t => {
  const target = file(t, 'project-mcp.json')
  const project = (index: number) => path.join(path.dirname(target), ...Array.from({ length: 10 }, () => '長'.repeat(80)), String(index))
  const store = new ProjectMcpRegistryStore(target)
  for (let index = 0; index < 128; index += 1) store.register(project(index))
  const next = new ProjectMcpRegistryStore(target)
  await withFsFailure('openSync', name => name === target, () => assert.throws(() => next.has(project(0)), /EBUSY/))
  assert.equal(next.has(project(127)), true)
})

test('a plugin preference changed right after a failed read never writes the defaults over the file', async t => {
  const changes: Array<(store: PluginPreferencesStore) => unknown> = [
    store => store.updateGlobal({ developerMode: true }),
    store => store.updatePlugin('other', { enabled: true }),
    store => store.removePlugin('other'),
    store => store.setLastCatalogAutoCheckDay('2026-12-23'),
  ]
  for (const change of changes) {
    const target = file(t, PLUGIN_PREFERENCES_FILENAME)
    new PluginPreferencesStore(path.dirname(target)).updatePlugin('mine', { enabled: true })
    const store = new PluginPreferencesStore(path.dirname(target))
    let failures = 1
    await withFsFailure('openSync', name => name === target && failures-- > 0, () => assert.throws(() => change(store)))
    change(store)
    assert.equal(new PluginPreferencesStore(path.dirname(target)).getPlugin('mine').enabled, true)
  }
})
