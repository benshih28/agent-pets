import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import type { PanelThemeValidation, UserPanelThemeRecord } from '#shared/types/panel-theme-user.ts'
import { installBackend } from '../src/backend.ts'
import { flush, mountComposable, useFakeBackend } from './support/composable-mount.mts'
import { builtinDefinition } from './support/panel-theme-fixtures.mts'
import './support/theme-editor-json.mts'
import { FakeStorage } from './support/agent-store-harness.mts'

Object.assign(globalThis, { localStorage: new FakeStorage() })
const { usePanelThemeEditor } = await import('../src/composables/usePanelThemeEditor.ts')
const { userPanelThemes } = await import('../src/composables/useMyPanelThemes.ts')
const { VALIDATE_DEBOUNCE_MS } = await import('../src/composables/usePanelThemeValidation.ts')

const ID = 'u-0123456789ab'
const record = (name = 'Mine'): UserPanelThemeRecord => ({ schemaVersion: 1, id: ID, name, createdAt: '', updatedAt: '', definition: builtinDefinition() })
const valid: PanelThemeValidation = { valid: true, issues: [], minDim: {} }
const themes = (list: UserPanelThemeRecord[], id?: string) => ({ ok: true as const, value: { themes: list, ...(id ? { id } : {}) } })

afterEach(() => {
  installBackend(undefined)
  userPanelThemes.value = []
})

async function open(t: import('node:test').TestContext, options: { id?: string | null; api?: Record<string, (...args: never[]) => unknown>; validation?: PanelThemeValidation } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stored = options.id ? [record()] : []
  userPanelThemes.value = stored
  const fake = useFakeBackend({
    listUserPanelThemes: () => Promise.resolve(themes(stored)),
    validatePanelTheme: () => Promise.resolve({ ok: true, value: options.validation ?? valid }),
    createUserPanelTheme: () => Promise.resolve(themes([record()], ID)),
    updateUserPanelTheme: () => Promise.resolve(themes([record()])),
    setPanelThemeSlot: () => Promise.resolve({ ok: true, value: null }),
    ...options.api,
  })
  let closed = 0
  const { result, unmount } = mountComposable(() => usePanelThemeEditor({ id: options.id ?? null, nonce: 1 }, () => { closed += 1 }))
  const validate = async () => {
    await flush()
    t.mock.timers.tick(VALIDATE_DEBOUNCE_MS)
    await flush()
  }
  await validate()
  return { editor: result, unmount, fake, validate, closed: () => closed }
}

const recolor = (h: Awaited<ReturnType<typeof open>>, value = '#123456') => h.editor.setColor('accent', value)

test('saving waits for a passing validation of the content on screen', async t => {
  const h = await open(t)
  assert.equal(h.editor.saveEnabled.value, true)
  recolor(h)
  await flush()
  assert.equal(h.editor.saveEnabled.value, false)
  assert.equal(await h.editor.save(), null)
  assert.equal(h.fake.callsOf('createUserPanelTheme').length, 0)
  await h.validate()
  assert.equal(h.editor.saveEnabled.value, true)
  h.unmount()
})

test('a theme that fails validation is never written', async t => {
  const h = await open(t, { validation: { valid: false, issues: [], minDim: {} } })
  assert.equal(await h.editor.save(), null)
  assert.equal(h.fake.callsOf('createUserPanelTheme').length, 0)
  assert.notEqual(h.editor.liveStatus.value, '')
  h.unmount()
})

test('a new theme is created with the trimmed name and then counts as saved', async t => {
  const h = await open(t)
  h.editor.draft.value = { ...h.editor.draft.value, name: '  Ocean  ' }
  assert.equal(await h.editor.save(), ID)
  assert.equal(h.fake.callsOf('createUserPanelTheme')[0].args[0], 'Ocean')
  assert.equal(h.editor.draft.value.id, ID)
  assert.equal(h.editor.draft.value.name, 'Ocean')
  h.editor.requestClose()
  assert.equal(h.closed(), 1)
  h.unmount()
})

test('edits made while a save is in flight stay unsaved', async t => {
  let answer!: (value: unknown) => void
  const h = await open(t, { api: { createUserPanelTheme: () => new Promise(resolve => { answer = resolve }) } })
  const saving = h.editor.save()
  recolor(h)
  h.editor.draft.value = { ...h.editor.draft.value, name: 'Typed later' }
  answer(themes([record()], ID))
  assert.equal(await saving, ID)
  assert.equal(h.editor.draft.value.name, 'Typed later')
  h.editor.requestClose()
  assert.equal(h.closed(), 0)
  assert.equal(h.editor.confirmingDiscard.value, true)
  h.editor.discard()
  assert.deepEqual([h.closed(), h.editor.confirmingDiscard.value], [1, false])
  h.unmount()
})

test('a refused save keeps the draft unsaved and reports the error', async t => {
  const h = await open(t, { api: { createUserPanelTheme: () => Promise.resolve({ ok: false, error: 'theme_limit_reached' }) } })
  assert.equal(await h.editor.save(), null)
  assert.equal(h.editor.draft.value.id, null)
  assert.notEqual(h.editor.errorText.value, '')
  h.unmount()
})

test('updating sends the name only when it changed', async t => {
  const h = await open(t, { id: ID })
  recolor(h)
  await h.validate()
  await h.editor.save()
  h.editor.draft.value = { ...h.editor.draft.value, name: 'Renamed' }
  await h.editor.save()
  const names = h.fake.callsOf('updateUserPanelTheme').map(call => [call.args[0], call.args[2]])
  assert.deepEqual(names, [[ID, undefined], [ID, 'Renamed']])
  h.unmount()
})

test('closing an untouched theme needs no confirmation', async t => {
  const h = await open(t)
  h.editor.requestClose()
  assert.deepEqual([h.closed(), h.editor.confirmingDiscard.value], [1, false])
  h.unmount()
})

test('applying saves a dirty theme first and applies nothing when that save fails', async t => {
  const failing = await open(t, { api: { createUserPanelTheme: () => Promise.resolve({ ok: false, error: 'invalid_panel_theme' }) } })
  await failing.editor.apply(['light'])
  assert.equal(failing.fake.callsOf('setPanelThemeSlot').length, 0)
  failing.unmount()

  t.mock.timers.reset()
  const h = await open(t)
  await h.editor.apply(['light', 'dark'])
  assert.equal(h.fake.callsOf('createUserPanelTheme').length, 1)
  assert.deepEqual(h.fake.callsOf('setPanelThemeSlot').map(call => [call.args[0], (call.args[1] as { themeId: string }).themeId]), [['light', ID], ['dark', ID]])
  h.unmount()
})

test('export only sends a saved, unchanged theme', async t => {
  const h = await open(t, { id: ID, api: { exportUserPanelTheme: () => Promise.resolve(themes([record()])) } })
  h.editor.exportTheme()
  await flush()
  recolor(h)
  h.editor.exportTheme()
  await flush()
  assert.deepEqual(h.fake.callsOf('exportUserPanelTheme').map(call => call.args), [[ID]])
  h.unmount()
})

test('undo steps back one change and reset restores the saved name and colours', async t => {
  const h = await open(t, { id: ID })
  const accent = () => h.editor.draft.value.definition.modes.light.colors.accent
  const original = accent()
  recolor(h, '#111111')
  recolor(h, '#222222')
  h.editor.undo()
  assert.equal(accent(), '#111111')
  h.editor.draft.value = { ...h.editor.draft.value, name: 'Other' }
  h.editor.reset()
  assert.equal(accent(), original)
  assert.equal(h.editor.draft.value.name, 'Mine')
  h.unmount()
})

test('the draft is rebuilt once a theme that was not yet listed arrives', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const late = record('Loaded later')
  late.definition.modes.light.colors.accent = '#ff0000'
  useFakeBackend({ listUserPanelThemes: () => Promise.resolve(themes([late])) })
  const { result, unmount } = mountComposable(() => usePanelThemeEditor({ id: ID, nonce: 1 }, () => {}))
  assert.equal(result.draft.value.id, null)
  await flush()
  assert.deepEqual([result.draft.value.id, result.draft.value.name], [ID, 'Loaded later'])
  assert.equal(result.seed.value, '#ff0000')
  unmount()
})
