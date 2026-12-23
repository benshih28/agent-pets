import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createPetMotion } from '../electron/main/pet-motion.ts'
import { createPetPlacement, RESIZE_PERSIST_DELAY_MS, WALK_PERSIST_DELAY_MS } from '../electron/main/pet-placement.ts'
import { EDGE_DWELL_MS, type WindowBounds } from '../electron/pet-window-mode.ts'
import { fakeBrowserWindow, fakeDisplay, fakeWebContents } from './support/fake-electron.mts'
import { fakeWindowPair } from './support/window-pair.mts'

const main = fakeDisplay(1, { x: 0, y: 0, width: 1920, height: 1080 })
const side = fakeDisplay(2, { x: 1920, y: 0, width: 1280, height: 800 })
const start: WindowBounds = { x: 800, y: 500, width: 260, height: 350 }
const bottomCentre = (bounds: WindowBounds) => ({ x: bounds.x + Math.round(bounds.width / 2), y: bounds.y + bounds.height })

function setup(t: TestContext, initial: WindowBounds = start) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  let bounds = { ...initial }
  let cursor = { x: 10, y: 10 }
  let visible = true
  let walkAllowed = true
  const log: string[] = []
  const windows = {
    pet: fakeBrowserWindow({
      getBounds: () => ({ ...bounds }),
      setBounds: (next: Partial<WindowBounds>) => { bounds = { ...bounds, ...next }; log.push('bounds') },
      setIgnoreMouseEvents: () => undefined,
      isDestroyed: () => false,
      isVisible: () => visible,
      webContents: fakeWebContents({ send: () => undefined }),
    }),
    panel: null,
  }
  const pair = fakeWindowPair(windows)
  const placement = createPetPlacement({
    windows: pair,
    screen: {
      getDisplayMatching: rect => (rect.x + rect.width / 2 >= side.bounds.x ? side : main),
      getAllDisplays: () => [main, side],
      getPrimaryDisplay: () => main,
      getCursorScreenPoint: () => cursor,
    },
    writeWindowState: () => { log.push('persist') },
    edgeModeEnabled: () => true,
    hasActivePermissionRequests: () => false,
    isDragging: () => motion.isDragging(),
    repositionPanel: () => { log.push('panel') },
    onVisibilityChanged: () => undefined,
    onModeApplied: () => undefined,
  })
  placement.setNormalBounds({ ...initial })
  const motion = createPetMotion({
    windows: pair,
    placement,
    cursorPoint: () => cursor,
    repositionPanel: () => { log.push('panel') },
    canWalk: () => walkAllowed,
  })
  t.after(() => { motion.dispose(); placement.dispose() })
  return {
    motion, placement, log, windows,
    bounds: () => bounds,
    moveCursor: (x: number, y: number) => { cursor = { x, y }; t.mock.timers.tick(16) },
    setVisible: (value: boolean) => { visible = value },
    allowWalk: (value: boolean) => { walkAllowed = value },
    count: (entry: string) => log.filter(item => item === entry).length,
  }
}

test('dragging follows the OS cursor at a fixed size and persists once at the end', t => {
  const h = setup(t)
  h.motion.startDrag()
  assert.equal(h.motion.isDragging(), true)
  h.moveCursor(15, 12)
  assert.deepEqual(h.bounds(), { ...start, x: 805, y: 502 })
  const moves = h.count('bounds')
  t.mock.timers.tick(16)
  assert.equal(h.count('bounds'), moves, 'an unmoved cursor writes no bounds')
  assert.equal(h.count('persist'), 0)
  h.motion.endDrag(true)
  assert.equal(h.motion.isDragging(), false)
  assert.equal(h.count('persist'), 1)
  assert.deepEqual(h.placement.normalBounds(), h.bounds())
  h.moveCursor(500, 500)
  assert.deepEqual(h.bounds(), { ...start, x: 805, y: 502 })
})

test('dropping the pet at an edge docks it after the dwell, a click without moving does not', t => {
  const h = setup(t, { ...start, x: 0 })
  h.motion.startDrag()
  h.motion.endDrag(false)
  t.mock.timers.tick(EDGE_DWELL_MS * 2)
  assert.equal(h.placement.mode(), 'normal')
  h.motion.startDrag()
  h.motion.endDrag(true)
  t.mock.timers.tick(EDGE_DWELL_MS)
  assert.equal(h.placement.mode(), 'edge')
  h.motion.hover()
  assert.equal(h.placement.mode(), 'normal')
  assert.deepEqual(h.bounds(), { ...start, x: 0 })
})

test('dragging a mini pet expands it first', t => {
  const h = setup(t)
  h.placement.setMode('mini')
  h.motion.startDrag()
  assert.equal(h.placement.mode(), 'normal')
  assert.deepEqual(h.bounds(), start)
})

test('a walk step is clamped to 24px, persists later, and stops when walking is not allowed', t => {
  const h = setup(t)
  h.motion.walk(100)
  t.mock.timers.tick(720)
  assert.equal(h.bounds().x, 824)
  assert.equal(h.count('persist'), 0)
  t.mock.timers.tick(WALK_PERSIST_DELAY_MS)
  assert.equal(h.count('persist'), 1)
  h.allowWalk(false)
  h.motion.walk(20)
  t.mock.timers.tick(720)
  assert.equal(h.bounds().x, 824)
})

test('a walk never crosses onto another display and yields to a drag', t => {
  const edge = { ...start, x: main.bounds.width - start.width }
  const h = setup(t, edge)
  h.motion.walk(24)
  t.mock.timers.tick(720)
  assert.deepEqual(h.bounds(), edge)
  h.motion.walk(-24)
  h.motion.startDrag()
  const held = h.bounds()
  t.mock.timers.tick(720)
  assert.deepEqual(h.bounds(), held)
})

test('resizing keeps the feet in place and coalesces the write', t => {
  const h = setup(t)
  h.motion.resize({ width: 400, height: 500 })
  t.mock.timers.tick(208)
  h.motion.resize({ width: 300, height: 200 })
  t.mock.timers.tick(208)
  assert.deepEqual({ width: h.bounds().width, height: h.bounds().height }, { width: 300, height: 200 })
  assert.deepEqual(bottomCentre(h.bounds()), bottomCentre(start))
  assert.equal(h.count('persist'), 0)
  t.mock.timers.tick(RESIZE_PERSIST_DELAY_MS)
  assert.equal(h.count('persist'), 1)
})

test('a resize that interrupts another still lands on the original feet position', t => {
  const h = setup(t)
  h.motion.resize({ width: 400, height: 500 })
  t.mock.timers.tick(48)
  h.motion.resize({ width: 300, height: 200 })
  t.mock.timers.tick(208)
  assert.deepEqual(bottomCentre(h.bounds()), bottomCentre(start))
})

test('after walking, a resize grows around the new position instead of jumping back', t => {
  const h = setup(t)
  h.motion.resize({ width: 300, height: 400 })
  t.mock.timers.tick(208)
  h.motion.walk(24)
  t.mock.timers.tick(720)
  h.motion.resize({ width: 320, height: 420 })
  t.mock.timers.tick(208)
  assert.equal(bottomCentre(h.bounds()).x, bottomCentre(start).x + 24)
})

test('resizing stays inside the work area and applies at once while hidden', t => {
  const h = setup(t, { ...start, x: 0 })
  h.setVisible(false)
  h.motion.resize({ width: 600, height: 1_600 })
  assert.deepEqual(h.bounds(), { x: 0, y: 0, width: 600, height: 1_600 })
})

test('a mini or docked pet only remembers the new size, standing where it stood', t => {
  const h = setup(t)
  h.placement.setMode('mini')
  const mini = h.bounds()
  h.motion.resize({ width: 400, height: 500 })
  t.mock.timers.tick(208)
  assert.deepEqual(h.bounds(), mini)
  assert.deepEqual(h.placement.normalBounds(), { x: 730, y: 350, width: 400, height: 500 })
  h.placement.setMode('normal')
  assert.deepEqual(bottomCentre(h.bounds()), bottomCentre(start))
})

test('a display change during a walk or resize is not undone by the running animation', t => {
  for (const move of ['walk', 'resize'] as const) {
    const h = setup(t)
    if (move === 'walk') h.motion.walk(24)
    else h.motion.resize({ width: 400, height: 500 })
    t.mock.timers.tick(32)
    h.placement.rehomeForDisplayChange()
    const rehomed = h.bounds()
    assert.deepEqual(rehomed, h.placement.normalBounds())
    const moves = h.count('bounds')
    t.mock.timers.tick(1_000)
    assert.deepEqual(h.bounds(), rehomed)
    assert.equal(h.count('bounds'), moves)
    t.mock.timers.reset()
  }
})

test('the pet does not start walking while it is being resized', t => {
  const h = setup(t)
  h.motion.resize({ width: 400, height: 500 })
  h.motion.walk(24)
  t.mock.timers.tick(1_000)
  assert.deepEqual(h.bounds(), { x: 730, y: 350, width: 400, height: 500 })
})

test('shrinking to mini during a resize is not undone by the running animation', t => {
  const h = setup(t)
  h.motion.resize({ width: 400, height: 500 })
  t.mock.timers.tick(32)
  h.placement.setMode('mini')
  const mini = h.bounds()
  t.mock.timers.tick(208)
  assert.deepEqual(h.bounds(), mini)
})

test('a closed window ends every movement', t => {
  const h = setup(t)
  h.motion.startDrag()
  const moves = h.count('bounds')
  h.windows.pet = fakeBrowserWindow({ isDestroyed: () => true })
  h.moveCursor(600, 600)
  assert.equal(h.motion.isDragging(), false)
  assert.equal(h.count('bounds'), moves)
  h.motion.walk(10)
  h.motion.resize({ width: 200, height: 200 })
  h.motion.endDrag(true)
  assert.equal(h.count('persist'), 0)
})

test('a drag and a resize never move the window at once, and the last requested size wins', t => {
  for (const resizeFirst of [true, false]) {
    for (const elapsed of [16, 64, 144, 256]) {
      const h = setup(t)
      const size = { width: 400, height: 500 }
      if (resizeFirst) h.motion.resize(size)
      else h.motion.startDrag()
      t.mock.timers.tick(elapsed)
      const feet = bottomCentre(h.bounds())
      if (resizeFirst) h.motion.startDrag()
      else h.motion.resize(size)
      h.moveCursor(60, 40)
      t.mock.timers.tick(400)
      const { width, height } = h.bounds()
      assert.deepEqual({ width, height }, size)
      assert.deepEqual(bottomCentre(h.bounds()), { x: feet.x + 50, y: feet.y + 30 })
      h.motion.endDrag(true)
      assert.deepEqual(h.placement.normalBounds(), h.bounds())
      t.mock.timers.reset()
    }
  }
})
