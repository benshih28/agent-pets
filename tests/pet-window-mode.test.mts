import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizePetWindowModeState } from '#shared/types/pet-window.ts'
import {
  EDGE_DWELL_MS,
  EDGE_HANDLE_LENGTH_PX,
  EDGE_PEEK_PX,
  clampWindowBounds,
  edgeWindowBounds,
  miniWindowBounds,
  nearestEdge,
} from '../electron/pet-window-mode.ts'

const workArea = { x: -1920, y: 0, width: 1920, height: 1080 }

test('clamps bounds to a display work area including negative monitor origins', () => {
  assert.deepEqual(
    clampWindowBounds({ x: -2100, y: -40, width: 240, height: 240 }, workArea),
    { x: -1920, y: 0, width: 240, height: 240 },
  )
})

test('mini mode preserves the normal pet bottom anchor', () => {
  const normal = { x: -900, y: 700, width: 260, height: 350 }
  const mini = miniWindowBounds(normal, workArea)
  assert.equal(mini.width, 96)
  assert.equal(mini.height, 96)
  assert.equal(mini.y + mini.height, normal.y + normal.height)
})

test('nearest edge requires a bounded dwell target', () => {
  assert.equal(nearestEdge({ x: -1920, y: 400, width: 260, height: 300 }, workArea), 'left')
  assert.equal(nearestEdge({ x: -1700, y: 400, width: 260, height: 300 }, workArea), null)
  assert.equal(EDGE_DWELL_MS, 650)
})

test('edge mode keeps a visible peek and preserves the normal size', () => {
  const normal = { x: -900, y: 700, width: 260, height: 350 }
  const edge = edgeWindowBounds(normal, workArea, 'left')
  assert.equal(edge.width, EDGE_PEEK_PX)
  assert.equal(edge.height, EDGE_HANDLE_LENGTH_PX)
  assert.equal(edge.x, workArea.x)
})

test('the bottom edge never docks by default but can be opted in', () => {
  const bottom = { x: -1500, y: 780, width: 260, height: 300 }
  assert.equal(nearestEdge(bottom, workArea), null)
  assert.equal(nearestEdge(bottom, workArea, 24, ['bottom']), 'bottom')
})

test('a mode state has an edge exactly when the pet is docked', () => {
  assert.deepEqual(normalizePetWindowModeState({ mode: 'edge', edge: 'left' }), { mode: 'edge', edge: 'left' })
  assert.deepEqual(normalizePetWindowModeState({ mode: 'edge' }), { mode: 'normal' })
  assert.deepEqual(normalizePetWindowModeState({ mode: 'edge', edge: 'middle' }), { mode: 'normal' })
  assert.deepEqual(normalizePetWindowModeState({ mode: 'mini', edge: 'left' }), { mode: 'mini' })
})
