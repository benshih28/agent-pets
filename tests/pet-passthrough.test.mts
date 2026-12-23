import assert from 'node:assert/strict'
import { afterEach, test, type TestContext } from 'node:test'
import { installBackend } from '../src/backend.ts'
import { FakeStorage } from './support/agent-store-harness.mts'
import { flush, mountComposable, useFakeBackend } from './support/composable-mount.mts'
import { EDGE_HOVER_EXPAND_MS } from '#shared/types/pet-window.ts'

class FakeElement {
  solid: boolean
  canvas: FakeCanvas | null
  constructor(solid = false, canvas: FakeCanvas | null = null) {
    this.solid = solid
    this.canvas = canvas
  }
  closest(selector: string): unknown {
    if (selector.includes('solid')) return this.solid ? this : null
    return this.canvas
  }
}
class FakeCanvas {
  width = 100
  height = 100
  reads: number[][] = []
  alpha = 0
  unreadable = false
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100 } }
  getContext() {
    return {
      getImageData: (...box: number[]) => {
        if (this.unreadable) throw new Error('tainted')
        this.reads.push(box)
        return { data: [0, 0, 0, this.alpha] }
      },
    }
  }
}
class Target {
  readonly listeners = new Map<string, Set<(event: unknown) => void>>()
  addEventListener = (type: string, fn: (event: unknown) => void) => { this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(fn)) }
  removeEventListener = (type: string, fn: (event: unknown) => void) => { this.listeners.get(type)?.delete(fn) }
  dispatch(type: string, event: unknown = {}) { for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event) }
  get size() { return [...this.listeners.values()].reduce((sum, set) => sum + set.size, 0) }
}

const win = new Target()
const root = new Target()
const frames = new Map<number, () => void>()
const observers: Array<{ disconnected: boolean; fire: () => void }> = []
class FakeObserver {
  disconnected = false
  fire: () => void
  constructor(fire: () => void) {
    this.fire = fire
    observers.push(this)
  }
  observe() {}
  disconnect() { this.disconnected = true }
}
let under: FakeElement | null = null
let frameId = 0
Object.assign(globalThis, {
  window: globalThis,
  localStorage: new FakeStorage(),
  Element: FakeElement,
  HTMLCanvasElement: FakeCanvas,
  ResizeObserver: FakeObserver,
  MutationObserver: FakeObserver,
  addEventListener: win.addEventListener,
  removeEventListener: win.removeEventListener,
  requestAnimationFrame: (fn: () => void) => { frames.set(++frameId, fn); return frameId },
  cancelAnimationFrame: (id: number) => { frames.delete(id) },
  document: { documentElement: root, elementFromPoint: () => under, querySelector: () => ({}) },
})

const { usePetPassthrough } = await import('../src/composables/usePetPassthrough.ts')
const { useAgentStore } = await import('../src/stores/agentStore.ts')

afterEach(() => {
  installBackend(undefined)
  win.listeners.clear()
  root.listeners.clear()
  frames.clear()
  observers.length = 0
  under = null
})

const runFrames = () => {
  const queued = [...frames.values()]
  frames.clear()
  for (const fn of queued) fn()
}

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 10_000
  t.mock.method(performance, 'now', () => now)
  const fake = useFakeBackend()
  const { result, unmount } = mountComposable(() => ({ store: useAgentStore(), passthrough: usePetPassthrough() }))
  result.passthrough.start()
  const move = (x = 10, y = 10) => {
    win.dispatch('mousemove', { clientX: x, clientY: y })
    runFrames()
  }
  const advance = (ms: number) => { now += ms }
  return {
    ...result, unmount, fake, move, advance,
    sent: () => fake.callsOf('setMousePassthrough').map(call => call.args[0]),
    hovers: () => fake.callsOf('notifyPetHover').length,
  }
}

test('clicks pass through empty space and are caught over solid parts and while dragging', t => {
  const h = setup(t)
  under = new FakeElement()
  h.move()
  under = new FakeElement(true)
  h.move()
  under = new FakeElement()
  h.move()
  h.store.isDragging = true
  h.move()
  assert.deepEqual(h.sent(), [true, false, true, false])
  h.unmount()
})

test('an unchanged verdict is repeated only after the resync interval', t => {
  const h = setup(t)
  under = new FakeElement()
  h.move()
  h.advance(1_499)
  h.move()
  assert.deepEqual(h.sent(), [true])
  h.advance(1)
  h.move()
  assert.deepEqual(h.sent(), [true, true])
  h.unmount()
})

test('mouse moves within one frame are evaluated once, at the latest position', t => {
  const h = setup(t)
  const canvas = new FakeCanvas()
  under = new FakeElement(false, canvas)
  win.dispatch('mousemove', { clientX: 10, clientY: 10 })
  win.dispatch('mousemove', { clientX: 50, clientY: 60 })
  assert.equal(frames.size, 1)
  runFrames()
  assert.deepEqual(canvas.reads, [[46, 56, 9, 9]])
  h.unmount()
})

test('the sprite canvas is hit only on opaque pixels, sampled inside its bounds', t => {
  const h = setup(t)
  const canvas = new FakeCanvas()
  under = new FakeElement(false, canvas)
  canvas.alpha = 255
  h.move(1, 99)
  assert.deepEqual(canvas.reads, [[0, 95, 6, 5]])
  h.move(100, 10)
  assert.equal(canvas.reads.length, 1, 'outside the canvas')
  assert.deepEqual(h.sent(), [false, true])
  canvas.alpha = 0
  h.advance(2_000)
  h.move(30, 30)
  assert.equal(h.sent().at(-1), true)
  h.unmount()
})

test('a pixel verdict is cached briefly while the cursor rests', t => {
  const h = setup(t)
  const canvas = new FakeCanvas()
  under = new FakeElement(false, canvas)
  h.move()
  h.advance(99)
  h.move()
  assert.equal(canvas.reads.length, 1)
  h.advance(1)
  h.move()
  assert.equal(canvas.reads.length, 2)
  h.unmount()
})

test('an unreadable canvas stays clickable', t => {
  const h = setup(t)
  const canvas = new FakeCanvas()
  under = new FakeElement(false, canvas)
  h.move()
  canvas.unreadable = true
  h.move(40, 40)
  assert.deepEqual(h.sent(), [true, false])
  h.unmount()
})

test('edge mode always catches the mouse and expands only after the cursor lingers', t => {
  const h = setup(t)
  under = new FakeElement()
  h.move()
  h.store.petWindowMode = { mode: 'edge', edge: 'left' }
  h.move()
  root.dispatch('mouseenter')
  t.mock.timers.tick(EDGE_HOVER_EXPAND_MS - 1)
  root.dispatch('mouseleave')
  t.mock.timers.tick(EDGE_HOVER_EXPAND_MS)
  assert.equal(h.hovers(), 0)
  root.dispatch('mouseenter')
  root.dispatch('mouseenter')
  t.mock.timers.tick(EDGE_HOVER_EXPAND_MS)
  assert.equal(h.hovers(), 1)
  assert.deepEqual(h.sent().at(-1), false)
  h.unmount()
})

test('a mode change forgets what was sent and re-evaluates a recent pointer', async t => {
  const h = setup(t)
  under = new FakeElement()
  h.move()
  h.store.petWindowMode = { mode: 'mini' }
  await flush()
  runFrames()
  assert.deepEqual(h.sent(), [true, true])
  h.unmount()
})

test('a layout change re-evaluates only a fresh pointer', t => {
  const h = setup(t)
  under = new FakeElement()
  h.move()
  under = new FakeElement(true)
  h.advance(4_000)
  observers[0].fire()
  observers[1].fire()
  assert.equal(frames.size, 1)
  runFrames()
  assert.deepEqual(h.sent(), [true, false])
  under = new FakeElement()
  observers[1].fire()
  runFrames()
  assert.deepEqual(h.sent(), [true, false, true], 'the mutation observer works on its own')
  h.advance(1)
  observers[0].fire()
  assert.equal(frames.size, 0)
  h.unmount()
})

test('stop removes every listener, observer, frame and hover timer', t => {
  const h = setup(t)
  h.store.petWindowMode = { mode: 'edge', edge: 'left' }
  root.dispatch('mouseenter')
  win.dispatch('mousemove', { clientX: 1, clientY: 1 })
  observers[0].fire()
  assert.equal(frames.size, 2)
  h.passthrough.stop()
  t.mock.timers.tick(EDGE_HOVER_EXPAND_MS)
  assert.deepEqual([win.size, root.size, frames.size, h.hovers()], [0, 0, 0, 0])
  assert.deepEqual(observers.map(observer => observer.disconnected), [true, true])
  h.unmount()
})
