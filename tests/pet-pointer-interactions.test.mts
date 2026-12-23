import assert from 'node:assert/strict'
import { afterEach, test, type TestContext } from 'node:test'
import { ref } from 'vue'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import { installBackend } from '../src/backend.ts'
import { FakeStorage } from './support/agent-store-harness.mts'
import { makeAgentStatusEvent } from './support/agent-status-event.mts'
import { flush, mountComposable, useFakeBackend } from './support/composable-mount.mts'

class FakeElement {
  match: string
  constructor(match = '') { this.match = match }
  closest(selector: string): FakeElement | null { return this.match && selector.includes(this.match) ? this : null }
}

const listeners = new Map<string, Set<(event: unknown) => void>>()
Object.assign(globalThis, {
  window: globalThis,
  localStorage: new FakeStorage(),
  Element: FakeElement,
  addEventListener: (type: string, fn: (event: unknown) => void) => { listeners.set(type, (listeners.get(type) ?? new Set()).add(fn)) },
  removeEventListener: (type: string, fn: (event: unknown) => void) => { listeners.get(type)?.delete(fn) },
})
const dispatch = (type: string, event: object) => { for (const fn of [...(listeners.get(type) ?? [])]) fn(event) }
const listening = () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0)

const { usePetPointerInteractions } = await import('../src/composables/usePetPointerInteractions.ts')
const { useAgentStore } = await import('../src/stores/agentStore.ts')

afterEach(() => {
  listeners.clear()
  installBackend(undefined)
})

const mouse = (patch: object = {}) => ({ button: 0, screenX: 100, screenY: 100, clientX: 0, ...patch }) as unknown as MouseEvent

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  ;(globalThis as unknown as { localStorage: FakeStorage }).localStorage.clear()
  const fake = useFakeBackend()
  const animations: string[] = []
  let dismissed = 0
  const area = ref({ getBoundingClientRect: () => ({ left: 0, width: 100 }) } as unknown as HTMLElement)
  const { result, unmount } = mountComposable(() => {
    const store = useAgentStore()
    const interactions = usePetPointerInteractions({
      clickAreaRef: area,
      animations: () => [{
        playReaction: reaction => { animations.push(reaction ?? 'default') },
        playCursorLook: direction => { animations.push(`look:${direction}`) },
      }],
      dismissCoach: () => { dismissed += 1 },
    })
    return { store, interactions }
  })
  const names = () => fake.calls.map(call => call.name).filter(name => !name.startsWith('on'))
  const count = (name: string) => fake.callsOf(name).length
  return { ...result, unmount, fake, animations, names, count, dismissed: () => dismissed }
}

test('a plain click releases the main-process drag poll and toggles the panel after the double-click window', async t => {
  const h = setup(t)
  h.interactions.onMouseDown(mouse())
  assert.equal(h.store.isDragging, true)
  assert.equal(h.dismissed(), 1)
  dispatch('mousemove', mouse({ screenX: 104, screenY: 96 }))
  dispatch('mouseup', mouse())
  h.interactions.onClick(mouse())
  assert.equal(h.store.isDragging, false)
  assert.equal(h.count('startDrag'), 0)
  assert.deepEqual(h.fake.callsOf('notifyDragEnd').map(call => call.args), [[false]])
  assert.equal(listening(), 0)
  t.mock.timers.tick(219)
  assert.equal(h.count('togglePanel'), 0)
  t.mock.timers.tick(1)
  assert.equal(h.count('togglePanel'), 1)
  h.unmount()
})

test('moving past the threshold starts one drag, and the release neither clicks nor leaves listeners', async t => {
  for (const to of [{ screenX: 105 }, { screenX: 95 }, { screenY: 105 }, { screenY: 95 }]) {
    t.mock.timers.reset()
    const h = setup(t)
    h.interactions.onMouseDown(mouse())
    dispatch('mousemove', mouse(to))
    assert.equal(h.count('startDrag'), 1, JSON.stringify(to))
    dispatch('mousemove', mouse({ screenX: 200 }))
    assert.equal(h.interactions.dragLift.value, true)
    dispatch('mouseup', mouse())
    h.interactions.onClick(mouse())
    h.interactions.onDoubleClick(mouse())
    t.mock.timers.tick(500)
    assert.deepEqual([h.count('startDrag'), h.count('togglePanel')], [1, 0])
    assert.deepEqual(h.fake.callsOf('notifyDragEnd').map(call => call.args), [[true]])
    assert.equal(h.interactions.dragLift.value, false)
    assert.deepEqual(h.animations, ['default'])
    assert.equal(listening(), 0)
    h.unmount()
  }
})

test('other mouse buttons neither drag nor click', async t => {
  const h = setup(t)
  h.interactions.onMouseDown(mouse({ button: 2 }))
  h.interactions.onClick(mouse({ button: 2 }))
  h.interactions.onDoubleClick(mouse({ button: 2 }))
  t.mock.timers.tick(500)
  assert.equal(h.store.isDragging, false)
  assert.equal(listening(), 0)
  assert.deepEqual(h.animations, [])
  assert.equal(h.count('togglePanel'), 0)
  h.unmount()
})

test('a double click pats the pet instead of toggling the panel', async t => {
  const h = setup(t)
  h.interactions.onClick(mouse())
  h.interactions.onClick(mouse())
  h.interactions.onDoubleClick(mouse())
  t.mock.timers.tick(500)
  assert.equal(h.count('togglePanel'), 0)
  assert.equal(h.animations.at(-1), 'encouraging')
  h.unmount()
})

test('unmounting cancels the pending panel toggle', async t => {
  const h = setup(t)
  h.interactions.onClick(mouse())
  h.unmount()
  t.mock.timers.tick(500)
  assert.equal(h.count('togglePanel'), 0)
})

test('only Enter and Space on the pet itself toggle the panel', async t => {
  const h = setup(t)
  let prevented = 0
  const key = (name: string, target: unknown = 'self') => h.interactions.onKeydown(
    { key: name, target, currentTarget: 'self', preventDefault: () => { prevented += 1 } } as unknown as KeyboardEvent,
  )
  key('a')
  key('Enter', 'child')
  assert.equal(h.count('togglePanel'), 0)
  key('Enter')
  key(' ')
  assert.deepEqual([h.count('togglePanel'), prevented], [2, 2])
  h.unmount()
})

test('the context menu appears only on the pet, and right-click hide replaces it when enabled', async t => {
  const h = setup(t)
  h.interactions.onContextMenu({ target: null } as unknown as MouseEvent)
  h.interactions.onContextMenu({ target: new FakeElement() } as unknown as MouseEvent)
  const onPet = { target: new FakeElement('data-pet-context-target') } as unknown as MouseEvent
  h.interactions.onContextMenu(onPet)
  h.store.rightClickHideEnabled = true
  h.interactions.onContextMenu(onPet)
  assert.deepEqual(h.names().filter(name => name === 'showPetContextMenu' || name === 'requestPetHide'), ['showPetContextMenu', 'requestPetHide'])
  h.unmount()
})

test('the pet looks toward the cursor once per direction change, outside the dead zone and cooldown', async t => {
  const h = setup(t)
  // reactionsActive 要等偏好載入完才成立。
  h.store.applyDesktopPreferences({ shimejiEnabled: true, locale: 'zh-TW' } as DesktopPreferences)
  const move0 = () => h.interactions.onMouseMove(mouse({ clientX: 90 }))
  move0()
  assert.deepEqual(h.animations, [], 'only an idle pet looks around')
  h.store.handleEvent(makeAgentStatusEvent('idle'))
  await flush()
  const move = (clientX: number) => h.interactions.onMouseMove(mouse({ clientX }))
  move(62)
  assert.deepEqual(h.animations, [], 'inside the dead zone')
  move(90)
  move(95)
  t.mock.timers.tick(349)
  move(10)
  assert.deepEqual(h.animations, ['look:1'])
  t.mock.timers.tick(1)
  move(10)
  assert.deepEqual(h.animations, ['look:1', 'look:-1'])
  t.mock.timers.tick(350)
  move(5)
  assert.equal(h.animations.length, 2, 'the same side is not repeated')
  h.store.isDragging = true
  t.mock.timers.tick(350)
  move(90)
  h.store.isDragging = false
  h.store.petWindowMode = { mode: 'edge', edge: 'left' }
  move(90)
  h.store.petWindowMode = { mode: 'normal' }
  h.store.shimejiEnabled = false
  move(90)
  assert.equal(h.animations.length, 2)
  h.unmount()
})
