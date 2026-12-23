import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { Display } from 'electron'
import { fakeBrowserWindow, fakeDisplay, fakeWebContents } from './support/fake-electron.mts'
import { IPC } from '#shared/ipc/contract.ts'
import { createPetPlacement, WALK_PERSIST_DELAY_MS } from '../electron/main/pet-placement.ts'
import { fakeWindowPair } from './support/window-pair.mts'
import { EDGE_DWELL_MS, EDGE_REDOCK_AFTER_MS, edgeWindowBounds, miniWindowBounds, type WindowBounds } from '../electron/pet-window-mode.ts'

const workArea = { x: 0, y: 0, width: 1920, height: 1080 }
const display = fakeDisplay(7, { ...workArea }, { ...workArea })
const centre: WindowBounds = { x: 800, y: 500, width: 260, height: 350 }
const fallbackSize = { width: 250, height: 232 }
const leftEdge: WindowBounds = { x: 0, y: 500, width: 260, height: 350 }

function fakeWindow(label: string, log: string[], bounds: WindowBounds) {
  let current = { ...bounds }
  let destroyed = false
  const sent: unknown[] = []
  return {
    getBounds: () => ({ ...current }),
    setBounds: (next: WindowBounds) => { current = { ...next }; log.push(`${label}.setBounds`) },
    setIgnoreMouseEvents: (value: boolean) => log.push(`${label}.ignoreMouse:${value}`),
    isDestroyed: () => destroyed,
    destroy: () => { destroyed = true },
    move: (next: WindowBounds) => { current = { ...next } },
    sent,
    webContents: fakeWebContents({
      send: (channel: string, ...args: unknown[]) => {
        log.push(`${label}.send:${channel}`)
        sent.push(args[0])
      },
    }),
  }
}

function setup(t: TestContext, options: { bounds?: WindowBounds; edgeModeEnabled?: boolean; permissionPending?: boolean; displays?: Display[] } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const log: string[] = []
  const pet = fakeWindow('pet', log, options.bounds ?? centre)
  const panel = fakeWindow('panel', log, { x: 0, y: 0, width: 400, height: 600 })
  const writes: unknown[] = []
  const flags = { edgeModeEnabled: options.edgeModeEnabled ?? true, permissionPending: options.permissionPending ?? false, dragging: false }
  let cursor = { x: 5, y: 5 }
  let cursorReads = 0
  const service = createPetPlacement({
    windows: fakeWindowPair({ pet: fakeBrowserWindow(pet), panel: fakeBrowserWindow(panel) }),
    screen: {
      getDisplayMatching: () => display,
      getAllDisplays: () => options.displays ?? [display],
      getPrimaryDisplay: () => display,
      getCursorScreenPoint: () => { cursorReads += 1; return cursor },
    },
    writeWindowState: value => { writes.push(value); log.push('writeWindowState') },
    edgeModeEnabled: () => flags.edgeModeEnabled,
    hasActivePermissionRequests: () => flags.permissionPending,
    isDragging: () => flags.dragging,
    repositionPanel: () => log.push('repositionPanel'),
    onVisibilityChanged: () => log.push('visibilityChanged'),
    onModeApplied: () => log.push('modeApplied'),
  })
  t.after(() => service.dispose())
  return {
    service, pet, panel, log, writes, flags,
    setCursor: (point: { x: number; y: number }) => { cursor = point },
    cursorReads: () => cursorReads,
  }
}

test('mini mode keeps the normal bounds and runs the mode-change side effects in order', t => {
  const { service, pet, log, writes } = setup(t)
  service.setMode('mini')
  assert.equal(service.mode(), 'mini')
  assert.deepEqual(service.normalBounds(), centre)
  assert.deepEqual(pet.getBounds(), miniWindowBounds(centre, workArea))
  assert.deepEqual(log, [
    'pet.ignoreMouse:false',
    'pet.setBounds',
    'repositionPanel',
    'writeWindowState',
    'visibilityChanged',
    `pet.send:${IPC.desktop.onPetWindowModeUpdated.channel}`,
    `panel.send:${IPC.desktop.onPetWindowModeUpdated.channel}`,
    'modeApplied',
  ])
  assert.deepEqual(writes.at(-1), {
    ...miniWindowBounds(centre, workArea),
    mode: 'mini',
    edge: undefined,
    displayId: display.id,
    displayBounds: display.bounds,
    normalBounds: centre,
  })
  service.toggleMini()
  assert.equal(service.mode(), 'normal')
  assert.deepEqual(pet.getBounds(), centre)
})

test('a pending permission request keeps the pet full size', t => {
  const { service } = setup(t, { permissionPending: true })
  service.setMode('mini')
  assert.equal(service.mode(), 'normal')
})

test('edge mode falls back to normal when the preference is off', t => {
  const { service } = setup(t, { bounds: leftEdge, edgeModeEnabled: false })
  service.applyMode({ mode: 'edge', edge: 'left' })
  assert.equal(service.mode(), 'normal')
  assert.equal(service.modeState().edge, undefined)
})

test('resting against an edge docks after the dwell and expands back to the exact bounds', t => {
  const { service, pet } = setup(t, { bounds: leftEdge })
  service.scheduleEdgeDwell()
  t.mock.timers.tick(EDGE_DWELL_MS - 1)
  assert.equal(service.mode(), 'normal')
  t.mock.timers.tick(1)
  assert.equal(service.mode(), 'edge')
  assert.equal(service.modeState().edge, 'left')
  assert.deepEqual(service.normalBounds(), leftEdge)
  assert.deepEqual(pet.getBounds(), edgeWindowBounds(leftEdge, workArea, 'left'))
  assert.deepEqual(service.modeState(), { mode: 'edge', edge: 'left' })
  service.setMode('normal')
  assert.deepEqual(pet.getBounds(), leftEdge)
  assert.deepEqual(service.modeState(), { mode: 'normal' })
})

test('moving away from the edge before the dwell ends cancels the dock', t => {
  const { service, pet } = setup(t, { bounds: leftEdge })
  service.scheduleEdgeDwell()
  pet.move(centre)
  t.mock.timers.tick(EDGE_DWELL_MS)
  assert.equal(service.mode(), 'normal')
  pet.move(leftEdge)
  t.mock.timers.tick(EDGE_DWELL_MS * 2)
  assert.equal(service.mode(), 'normal')
})

test('away from every edge no dwell is scheduled', t => {
  const { service, pet } = setup(t)
  service.scheduleEdgeDwell()
  pet.move(leftEdge)
  t.mock.timers.tick(EDGE_DWELL_MS * 2)
  assert.equal(service.mode(), 'normal')
})

test('after a hover-expand the pet re-docks once the cursor stays away', t => {
  const { service, setCursor } = setup(t, { bounds: leftEdge })
  setCursor({ x: 1500, y: 100 })
  service.scheduleEdgeRedock()
  t.mock.timers.tick(400)
  t.mock.timers.tick(EDGE_REDOCK_AFTER_MS)
  assert.equal(service.mode(), 'normal', 'the re-dock hands over to the dwell timer')
  t.mock.timers.tick(EDGE_DWELL_MS)
  assert.equal(service.mode(), 'edge')
})

test('a cursor over the pet keeps it expanded', t => {
  const { service, setCursor } = setup(t, { bounds: leftEdge })
  setCursor({ x: 10, y: 600 })
  service.scheduleEdgeRedock()
  t.mock.timers.tick(400 * 10)
  assert.equal(service.mode(), 'normal')
})

test('dispose stops the re-dock poll and the dwell timer', t => {
  const { service, setCursor, cursorReads } = setup(t, { bounds: leftEdge })
  setCursor({ x: 1500, y: 100 })
  service.scheduleEdgeRedock()
  t.mock.timers.tick(400)
  const reads = cursorReads()
  assert.ok(reads > 0)
  service.dispose()
  t.mock.timers.tick(400 * 10)
  assert.equal(cursorReads(), reads)
  service.scheduleEdgeDwell()
  service.dispose()
  t.mock.timers.tick(EDGE_DWELL_MS * 2)
  assert.equal(service.mode(), 'normal')
})

test('shimeji position writes are debounced', t => {
  const { service, writes } = setup(t)
  service.schedulePersist(WALK_PERSIST_DELAY_MS)
  service.schedulePersist(WALK_PERSIST_DELAY_MS)
  t.mock.timers.tick(1_999)
  assert.equal(writes.length, 0)
  t.mock.timers.tick(1)
  assert.equal(writes.length, 1)
  service.flush()
  assert.equal(writes.length, 1)
})

test('a display change re-clamps the current mode and broadcasts without touching the tray', t => {
  const { service, pet, log } = setup(t)
  service.setMode('mini')
  log.length = 0
  service.setNormalBounds({ x: 5000, y: 5000, width: 260, height: 350 })
  service.rehomeForDisplayChange()
  const clamped = { x: workArea.width - 260, y: workArea.height - 350, width: 260, height: 350 }
  assert.deepEqual(service.normalBounds(), clamped)
  assert.deepEqual(pet.getBounds(), miniWindowBounds(clamped, workArea))
  assert.ok(!log.includes('modeApplied'))
  assert.ok(log.includes('writeWindowState'))
})

test('a destroyed pet window is left alone', t => {
  const { service, pet, log } = setup(t)
  pet.destroy()
  service.setMode('mini')
  service.rehomeForDisplayChange()
  service.persistNow()
  assert.equal(service.mode(), 'normal')
  assert.deepEqual(log, [])
})

test('a saved state is restored on its own display, then by its bounds, then on the primary display', t => {
  const side = fakeDisplay(9, { x: 1920, y: 0, width: 1280, height: 800 })
  const { service } = setup(t, { displays: [display, side] })
  const saved = { x: 5000, y: 5000, width: 260, height: 350 }
  assert.equal(service.restore({ ...saved, displayId: 9 }, fallbackSize).x, 1920 + 1280 - 260)
  assert.equal(service.restore({ ...saved, displayId: 404 }, fallbackSize).x, 1920 - 260)
  assert.equal(service.restore({ x: 5000, y: 5000 }, fallbackSize).x, 1920 - 250)
})

test('restore without a saved state docks the default size at the primary bottom-right', t => {
  const { service } = setup(t)
  const bounds = service.restore(null, fallbackSize)
  assert.deepEqual(bounds, { x: 1920 - 250 - 30, y: 1080 - 232 - 30, width: 250, height: 232 })
  assert.deepEqual(service.normalBounds(), bounds)
  assert.equal(service.mode(), 'normal')
  assert.equal(service.modeState().edge, undefined)
})

test('restore uses the persisted size and falls back per missing dimension', t => {
  const { service } = setup(t)
  const bounds = service.restore({ x: 400, y: 300, height: 300 }, fallbackSize)
  assert.equal(bounds.x, 400)
  assert.equal(bounds.y, 300)
  assert.equal(bounds.width, 250)
  assert.equal(bounds.height, 300)
})

test('restore prefers the saved normal bounds and clamps them into the work area', t => {
  const { service } = setup(t)
  const bounds = service.restore({ x: 0, y: 0, normalBounds: { x: 5000, y: 5000, width: 260, height: 350 } }, fallbackSize)
  assert.equal(bounds.x + bounds.width <= 1920, true)
  assert.equal(bounds.y + bounds.height <= 1080, true)
  assert.deepEqual(service.normalBounds(), bounds)
})

test('restore brings back mini mode with the mini bounds and keeps the normal bounds', t => {
  const { service } = setup(t)
  const bounds = service.restore({ x: 0, y: 0, mode: 'mini', normalBounds: centre }, fallbackSize)
  assert.equal(service.mode(), 'mini')
  assert.equal(service.modeState().edge, undefined)
  assert.deepEqual(service.normalBounds(), centre)
  assert.deepEqual(bounds, miniWindowBounds(centre, workArea))
})

test('restore brings back edge mode when still attached to the saved edge', t => {
  const { service } = setup(t)
  const bounds = service.restore({ x: 0, y: 500, mode: 'edge', edge: 'left', normalBounds: leftEdge }, fallbackSize)
  assert.equal(service.mode(), 'edge')
  assert.equal(service.modeState().edge, 'left')
  assert.deepEqual(service.normalBounds(), leftEdge)
  assert.deepEqual(bounds, edgeWindowBounds(leftEdge, workArea, 'left'))
})

test('restore infers the edge when the saved state has none', t => {
  const { service } = setup(t)
  service.restore({ x: 0, y: 500, mode: 'edge', normalBounds: leftEdge }, fallbackSize)
  assert.equal(service.mode(), 'edge')
  assert.equal(service.modeState().edge, 'left')
})

test('restore falls back to normal when the saved edge no longer matches', t => {
  const { service } = setup(t)
  const bounds = service.restore({ x: 0, y: 500, mode: 'edge', edge: 'right', normalBounds: leftEdge }, fallbackSize)
  assert.equal(service.mode(), 'normal')
  assert.equal(service.modeState().edge, undefined)
  assert.deepEqual(bounds, leftEdge)
})

test('restore falls back to normal when the pet is no longer near an edge', t => {
  const { service } = setup(t)
  const bounds = service.restore({ x: 800, y: 500, mode: 'edge', edge: 'left', normalBounds: centre }, fallbackSize)
  assert.equal(service.mode(), 'normal')
  assert.equal(service.modeState().edge, undefined)
  assert.deepEqual(bounds, centre)
})

test('restore ignores a saved edge mode when the edge preference is off', t => {
  const { service } = setup(t, { edgeModeEnabled: false })
  const bounds = service.restore({ x: 0, y: 500, mode: 'edge', edge: 'left', normalBounds: leftEdge }, fallbackSize)
  assert.equal(service.mode(), 'normal')
  assert.equal(service.modeState().edge, undefined)
  assert.deepEqual(bounds, leftEdge)
})
