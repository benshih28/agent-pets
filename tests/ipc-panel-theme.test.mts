import { createPathPicker } from '../electron/ipc/path-picker.ts'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test from 'node:test'
import type { BrowserWindow, IpcMain } from 'electron'
import { createPanelThemeIpc, type PanelThemeIpcDependencies } from '../electron/ipc/panel-theme.ts'
import { IPC } from '#shared/ipc/contract.ts'
import { PanelThemeStore } from '../electron/panel-theme-store.ts'
import { PanelThemeRuntime, type PanelThemeRuntimeContext } from '../electron/main/panel-theme-runtime.ts'
import { panelThemePluginImageDirectory } from '../electron/panel-theme-images.ts'
import { DARK_COLORS, LIGHT_COLORS, jpeg, png, theme } from './support/panel-theme-fixtures.mts'
import { tempDirectory } from './support/temp-dir.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { fakeIpcSource, ipcEvent, ipcWindows } from './support/ipc-harness.mts'
import type { TestContext } from 'node:test'

const REF = { pluginId: 'theme-pack', themeId: 'aurora' }

function fixture(t: TestContext, options: { available?: boolean; dialog?: string[] | null } = {}) {
  const directory = tempDirectory(t, 'agent-pets-ipc-panel-theme-')
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const register = (channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler) }
  const ipcMain = { handle: register, on: register } as unknown as IpcMain
  const calls: string[] = []
  const files = new Map<string, Uint8Array>()
  const themes = [
    theme({ modes: { light: { colors: LIGHT_COLORS, userImage: { allowed: true, overlay: { color: '#eef6f6', opacity: 0.9 } } }, dark: { colors: DARK_COLORS } } }),
  ]
  const runtime = new PanelThemeRuntime({
    userDataDirectory: directory,
    pluginRoot: (pluginId, version) => path.join(directory, 'plugins', pluginId, version),
    readRegularFileWithin: async () => null,
    send: () => { calls.push('publish') },
    sendPetStatus: () => {},
    rendererOrigin: () => null,
    sendPluginTheme: () => {},
    schedulePluginTheme: () => {},
    now: () => Date.parse('2026-11-08T00:00:00.000Z'),
  })
  const install = (pluginId: string, contributions: unknown[], enabled: boolean) => {
    runtime.sync({
      registry: [{ id: pluginId, currentVersion: '1.0.0', status: 'installed' }],
      contexts: new Map([[pluginId, {
        manifest: { name: { 'zh-TW': pluginId, 'en-US': pluginId }, contributes: { panelThemes: contributions as PanelThemeRuntimeContext['manifest']['contributes']['panelThemes'] } },
        enabled,
        pluginsEnabled: true,
      }]]),
      pluginsEnabled: true,
    })
    calls.length = 0
  }
  install('theme-pack', themes, options.available ?? true)
  const setAppearance = runtime.setPanelAppearance.bind(runtime)
  runtime.setPanelAppearance = appearance => {
    calls.push(`appearance:${appearance.mode}:${appearance.forcedColors}`)
    setAppearance(appearance)
  }
  const window = { isDestroyed: () => false } as unknown as BrowserWindow
  const deps: PanelThemeIpcDependencies = {
    themes: () => runtime,
    paths: createPathPicker({
      isOpen: () => false,
      showOpenDialog: async (_window, dialogOptions) => {
        calls.push(`picker:${dialogOptions.filters![0]!.extensions.join(',')}`)
        return options.dialog === null || !options.dialog?.length ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [options.dialog.shift()!] }
      },
      showSaveDialog: async () => ({ canceled: true, filePath: '' }),
    }, () => window),
    translate: key => key,
    readUserImage: async filePath => {
      const bytes = files.get(filePath)
      return bytes ? { ok: true, bytes } : { ok: false, error: 'image_invalid' }
    },
  }
  registerIpc(ipcMain, ipcWindows, { panelTheme: createPanelThemeIpc(deps) })
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(ipcEvent('panel'), ...args)
  // 每次都從磁碟重讀，看到的是實際寫下去的內容。
  const store = {
    get: () => new PanelThemeStore(directory).get(),
    getUserImage: (...args: Parameters<PanelThemeStore['getUserImage']>) => new PanelThemeStore(directory).getUserImage(...args),
  }
  return {
    handlers, calls, files, store, invoke, install,
    imageExists: (pluginId: string, file: string) => fs.existsSync(path.join(panelThemePluginImageDirectory(directory, pluginId)!, file)),
  }
}

test('every panel theme channel rejects senders other than the panel main frame', async (t) => {
  const context = fixture(t)
  const channels = [
    IPC.panelTheme.getPanelThemeState.channel, IPC.panelTheme.setPanelThemeSlot.channel, IPC.panelTheme.importPanelThemeUserImage.channel,
    IPC.panelTheme.clearPanelThemeUserImage.channel, IPC.panelTheme.setPanelThemeUserImageOptions.channel, IPC.panelTheme.setPanelThemeAppearance.channel,
  ]
  assert.deepEqual([...context.handlers.keys()].sort(), [...channels, IPC.panelTheme.getPetStatusTheme.channel].sort())
  for (const channel of channels) {
    const call = (event: unknown) => context.handlers.get(channel)!(event, 'light', REF)
    const rejected = [ipcEvent('pet'), fakeIpcSource()]
    if (channel === IPC.panelTheme.setPanelThemeAppearance.channel) rejected.forEach(call)
    else for (const event of rejected) assert.throws(() => call(event), /Unauthorized/)
  }
  assert.deepEqual(context.calls, [])
  for (const event of [ipcEvent('panel'), fakeIpcSource()]) {
    assert.throws(() => context.handlers.get(IPC.panelTheme.getPetStatusTheme.channel)!(event), /Unauthorized/)
  }
  assert.deepEqual(context.handlers.get(IPC.panelTheme.getPetStatusTheme.channel)!(ipcEvent('pet')), { light: null, dark: null })
})

test('appearance report accepts exactly { mode, forcedColors } from the panel and ignores anything else', (t) => {
  const context = fixture(t)
  const send = (payload: unknown) => context.handlers.get(IPC.panelTheme.setPanelThemeAppearance.channel)!(ipcEvent('panel'), payload)
  for (const payload of [
    null, 'dark', [], { mode: 'sepia', forcedColors: false }, { mode: 'dark' }, { mode: 'dark', forcedColors: 'yes' },
    { mode: 'dark', forcedColors: false, pluginId: 'theme-pack' },
  ]) send(payload)
  assert.deepEqual(context.calls, [])
  send({ mode: 'dark', forcedColors: false })
  send({ mode: 'light', forcedColors: true })
  assert.deepEqual(context.calls, ['appearance:dark:false', 'appearance:light:true'])
})

test('slot set validates mode, ref shape and the live catalog; one slot per mode is replaced', async (t) => {
  const context = fixture(t)
  assert.deepEqual(await context.invoke(IPC.panelTheme.setPanelThemeSlot.channel, 'sepia', REF), { ok: false, error: 'invalid_request' })
  assert.deepEqual(await context.invoke(IPC.panelTheme.setPanelThemeSlot.channel, 'light', { ...REF, x: 1 }), { ok: false, error: 'invalid_request' })
  assert.deepEqual(await context.invoke(IPC.panelTheme.setPanelThemeSlot.channel, 'light', { pluginId: 'theme-pack', themeId: 'missing' }), { ok: false, error: 'theme_unavailable' })
  assert.equal((await context.invoke(IPC.panelTheme.setPanelThemeSlot.channel, 'light', REF) as { ok: boolean }).ok, true)
  assert.deepEqual(context.store.get().slots.light, REF)
  assert.equal(context.calls.filter(call => call === 'publish').length, 1)
  context.install('other-pack', [theme({ id: 'night' })], true)
  assert.equal((await context.invoke(IPC.panelTheme.setPanelThemeSlot.channel, 'light', { pluginId: 'other-pack', themeId: 'night' }) as { ok: boolean }).ok, true)
  assert.deepEqual(context.store.get().slots.light, { pluginId: 'other-pack', themeId: 'night' })
  assert.equal((await context.invoke(IPC.panelTheme.setPanelThemeSlot.channel, 'light', null) as { ok: boolean }).ok, true)
  assert.equal(context.store.get().slots.light, null)
  assert.equal(context.calls.filter(call => call === 'publish').length, 2)
})

test('disabled plugins are not in the catalog: slot set and image import return theme_unavailable', async (t) => {
  const context = fixture(t, { available: false })
  assert.deepEqual(await context.invoke(IPC.panelTheme.setPanelThemeSlot.channel, 'light', REF), { ok: false, error: 'theme_unavailable' })
  assert.deepEqual(await context.invoke(IPC.panelTheme.importPanelThemeUserImage.channel, REF, 'light'), { ok: false, error: 'theme_unavailable' })
})

test('import: image_not_allowed, cancel, invalid bytes, then a JPEG with EXIF rotation is stored by sha256', async (t) => {
  const context = fixture(t, { dialog: ['/photos/a.gif', '/photos/b.png', '/photos/c.jpg', '/photos/d.jpg'] })
  assert.deepEqual(await context.invoke(IPC.panelTheme.importPanelThemeUserImage.channel, REF, 'dark'), { ok: false, error: 'image_not_allowed' })
  assert.equal(context.calls.some(call => call.startsWith('picker:')), false)
  context.files.set('/photos/a.gif', new TextEncoder().encode('GIF89a'))
  assert.deepEqual(await context.invoke(IPC.panelTheme.importPanelThemeUserImage.channel, REF, 'light'), { ok: false, error: 'image_invalid' })
  context.files.set('/photos/b.png', png(256, 256, { animated: true }))
  assert.deepEqual(await context.invoke(IPC.panelTheme.importPanelThemeUserImage.channel, REF, 'light'), { ok: false, error: 'image_invalid', reason: 'animated' })
  const first = jpeg(4032, 3024, { orientation: 6 })
  context.files.set('/photos/c.jpg', first)
  assert.equal((await context.invoke(IPC.panelTheme.importPanelThemeUserImage.channel, REF, 'light') as { ok: boolean }).ok, true)
  const stored = context.store.getUserImage(REF, 'light')!
  assert.match(stored.file, /^[0-9a-f]{64}\.jpg$/)
  assert.equal(stored.width, 4032)
  assert.equal(stored.dim, 0.9)
  assert.ok(context.imageExists('theme-pack', stored.file))
  assert.ok(context.calls.includes('picker:png,jpg,jpeg,webp'))
  context.files.set('/photos/d.jpg', jpeg(800, 600))
  assert.equal((await context.invoke(IPC.panelTheme.importPanelThemeUserImage.channel, REF, 'light') as { ok: boolean }).ok, true)
  assert.equal(context.imageExists('theme-pack', stored.file), false)
  assert.deepEqual(await context.invoke(IPC.panelTheme.importPanelThemeUserImage.channel, REF, 'light'), { ok: false, error: 'cancelled', cancelled: true })
})

test('options: reject (never clamp) dims below the minimum, odd blurs and unknown keys; clear deletes the file', async (t) => {
  const context = fixture(t, { dialog: ['/photos/c.jpg'] })
  context.files.set('/photos/c.jpg', jpeg(800, 600))
  await context.invoke(IPC.panelTheme.importPanelThemeUserImage.channel, REF, 'light')
  const file = context.store.getUserImage(REF, 'light')!.file
  for (const options of [
    { fit: 'cover', position: 'center', dim: 0.5, blur: 0 },
    { fit: 'cover', position: 'center', dim: 0.96, blur: 0 },
    { fit: 'cover', position: 'center', dim: 0.905, blur: 0 },
    { fit: 'cover', position: 'center', dim: 0.9, blur: 4 },
    { fit: 'stretch', position: 'center', dim: 0.9, blur: 0 },
    { fit: 'cover', position: 'center', dim: 0.9, blur: 0, url: 'https://example.com' },
    null,
  ]) {
    assert.deepEqual(await context.invoke(IPC.panelTheme.setPanelThemeUserImageOptions.channel, REF, 'light', options), { ok: false, error: 'invalid_request' })
  }
  assert.equal((await context.invoke(IPC.panelTheme.setPanelThemeUserImageOptions.channel, REF, 'light', { fit: 'tile', position: 'top-left', dim: 0.95, blur: 24 }) as { ok: boolean }).ok, true)
  assert.equal(context.store.getUserImage(REF, 'light')!.blur, 24)
  assert.ok(context.imageExists('theme-pack', file))
  assert.equal((await context.invoke(IPC.panelTheme.clearPanelThemeUserImage.channel, REF, 'light') as { ok: boolean }).ok, true)
  assert.equal(context.imageExists('theme-pack', file), false)
  assert.equal(context.store.getUserImage(REF, 'light'), null)
  assert.deepEqual(await context.invoke(IPC.panelTheme.setPanelThemeUserImageOptions.channel, REF, 'light', { fit: 'cover', position: 'center', dim: 0.9, blur: 0 }), { ok: false, error: 'invalid_request' })
})
