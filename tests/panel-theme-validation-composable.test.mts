import assert from 'node:assert/strict'
import { afterEach, test, type TestContext } from 'node:test'
import { ref, shallowRef } from 'vue'
import type { PanelThemeValidation, UserPanelThemeDefinition } from '#shared/types/panel-theme-user.ts'
import { installBackend } from '../src/backend.ts'
import { usePanelThemeValidation, VALIDATE_DEBOUNCE_MS } from '../src/composables/usePanelThemeValidation.ts'
import { flush, mountComposable, useFakeBackend } from './support/composable-mount.mts'
import { builtinDefinition } from './support/panel-theme-fixtures.mts'

afterEach(() => {
  installBackend(undefined)
})

const valid = (minDim = 0.5): PanelThemeValidation => ({ valid: true, issues: [], minDim: { light: minDim } })
const ok = (value: PanelThemeValidation) => ({ ok: true as const, value })

function setup(t: TestContext, respond?: () => Promise<unknown>) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const answers: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = []
  const fake = useFakeBackend({
    validatePanelTheme: respond ?? (() => new Promise((resolve, reject) => answers.push({ resolve, reject }))),
  })
  const key = ref('a')
  const definition = shallowRef<UserPanelThemeDefinition>(builtinDefinition())
  const { result, unmount } = mountComposable(() => usePanelThemeValidation(() => key.value, () => definition.value))
  const sent = () => fake.callsOf('validatePanelTheme').map(call => call.args[0] as UserPanelThemeDefinition)
  const edit = async (next: string, scale = 1) => {
    definition.value = { ...definition.value, typography: { ...definition.value.typography, scale } }
    key.value = next
    await flush()
  }
  const elapse = async (ms = VALIDATE_DEBOUNCE_MS) => {
    t.mock.timers.tick(ms)
    await flush()
  }
  return { result, unmount, key, definition, answers, sent, edit, elapse }
}

test('rapid edits are validated once, with the last content, after the debounce', async t => {
  const h = setup(t)
  await h.elapse(VALIDATE_DEBOUNCE_MS - 1)
  await h.edit('b', 1.1)
  await h.elapse(VALIDATE_DEBOUNCE_MS - 1)
  await h.edit('c', 1.2)
  await h.elapse(VALIDATE_DEBOUNCE_MS - 1)
  assert.equal(h.sent().length, 0)
  await h.elapse(1)
  assert.deepEqual(h.sent().map(item => item.typography.scale), [1.2])
  h.unmount()
})

test('an older answer that arrives after a newer one is dropped', async t => {
  const h = setup(t)
  await h.elapse()
  await h.edit('b')
  await h.elapse()
  h.answers[1].resolve(ok(valid(0.7)))
  await flush()
  h.answers[0].resolve(ok(valid(0.1)))
  await flush()
  assert.deepEqual(h.result.validation.value, valid(0.7))
  assert.equal(h.result.validationCurrent.value, true)
  h.unmount()
})

test('an answer requested before the content went away and came back is still stale', async t => {
  const h = setup(t)
  await h.elapse()
  await h.edit('b')
  await h.edit('a')
  h.answers[0].resolve(ok(valid()))
  await flush()
  assert.equal(h.result.validation.value, null)
  assert.equal(h.result.validationCurrent.value, false)
  h.unmount()
})

test('an answer is dropped when the content changed before the next validation was scheduled', async t => {
  const h = setup(t)
  await h.elapse()
  // 先回應再改內容：回應的後續處理排在 watcher 之前，只剩內容比對能擋。
  h.answers[0].resolve(ok(valid()))
  h.key.value = 'b'
  await flush()
  assert.equal(h.result.validation.value, null)
  h.key.value = 'a'
  await flush()
  assert.equal(h.result.validationCurrent.value, false)
  h.unmount()
})

for (const [name, respond] of [
  ['the backend rejects', () => Promise.reject(new Error('down'))],
  ['the backend answers ok:false', () => Promise.resolve({ ok: false, error: 'invalid_request' })],
  ['the backend answers nothing', () => Promise.resolve(undefined)],
] as const) {
  test(`when ${name} the failure is flagged until the next edit`, async t => {
    const h = setup(t, respond)
    await h.elapse()
    assert.equal(h.result.validationFailed.value, true)
    assert.equal(h.result.validationCurrent.value, false)
    assert.equal(h.result.validation.value, null)
    await h.edit('b')
    assert.equal(h.result.validationFailed.value, false)
    await h.elapse()
    assert.equal(h.result.validationFailed.value, true)
    h.unmount()
  })
}

test('without a backend the validation is flagged as failed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  installBackend(undefined)
  const { result, unmount } = mountComposable(() => usePanelThemeValidation(() => 'a', builtinDefinition))
  t.mock.timers.tick(VALIDATE_DEBOUNCE_MS)
  await flush()
  assert.equal(result.validationFailed.value, true)
  assert.equal(result.validationCurrent.value, false)
  unmount()
})

test('validationCurrent says whether the last accepted answer belongs to the content on screen', async t => {
  const h = setup(t)
  assert.equal(h.result.validationCurrent.value, false)
  await h.elapse()
  assert.equal(h.result.validationCurrent.value, false)
  h.answers[0].resolve(ok(valid()))
  await flush()
  assert.equal(h.result.validationCurrent.value, true)
  await h.edit('b')
  assert.equal(h.result.validationCurrent.value, false)
  assert.deepEqual(h.result.validation.value, valid(), 'the old result stays visible while the new one is pending')
  await h.edit('a')
  assert.equal(h.result.validationCurrent.value, true)
  h.unmount()
})

test('scheduleValidation retries the same content after a failure', async t => {
  const h = setup(t)
  await h.elapse()
  h.answers[0].reject(new Error('down'))
  await flush()
  h.result.scheduleValidation()
  assert.equal(h.result.validationFailed.value, false)
  await h.elapse()
  h.answers[1].resolve(ok(valid()))
  await flush()
  assert.equal(h.result.validationCurrent.value, true)
  h.unmount()
})

test('unmounting cancels the pending request and ignores one already in flight', async t => {
  const pending = setup(t)
  pending.unmount()
  await pending.elapse()
  assert.equal(pending.sent().length, 0)

  t.mock.timers.reset()
  const inFlight = setup(t)
  await inFlight.elapse()
  inFlight.unmount()
  inFlight.answers[0].resolve(ok(valid()))
  await flush()
  assert.equal(inFlight.result.validation.value, null)
  assert.equal(inFlight.result.validationCurrent.value, false)
  assert.equal(inFlight.result.validationFailed.value, false)
})

test('the backend receives a copy of the definition', async t => {
  const h = setup(t)
  await h.elapse()
  const [sent] = h.sent()
  assert.deepEqual(sent, h.definition.value)
  assert.notEqual(sent, h.definition.value)
  assert.notEqual(sent.modes.light.colors, h.definition.value.modes.light.colors)
  h.unmount()
})
