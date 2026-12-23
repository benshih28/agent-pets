import * as path from 'node:path'
import type { PetEdge, PetWindowMode } from '#shared/types/pet-window.ts'
import { writeTextAtomic } from './safe-config-write.ts'
import { setupEnvironment } from './setup-environment.ts'
import { readFile } from './integrations/files.ts'

function windowStatePath(): string {
  return path.join(setupEnvironment().userData(), 'window-state.json')
}

interface SavedBounds {
  x: number
  y: number
  width: number
  height: number
}

type PetWindowState = {
  x: number
  y: number
  width?: number
  height?: number
  mode?: PetWindowMode
  edge?: PetEdge
  displayId?: number
  displayBounds?: SavedBounds
  normalBounds?: SavedBounds
}

function finiteStateNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function parseSavedBounds(value: unknown): SavedBounds | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (!finiteStateNumber(raw.x) || !finiteStateNumber(raw.y)
    || !finiteStateNumber(raw.width) || !finiteStateNumber(raw.height)) return undefined
  if (raw.width <= 0 || raw.height <= 0) return undefined
  return {
    x: raw.x,
    y: raw.y,
    width: raw.width,
    height: raw.height,
  }
}

export function readWindowState(): PetWindowState | null {
  const raw = readFile(windowStatePath())
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (finiteStateNumber(parsed.x) && finiteStateNumber(parsed.y)) {
      const mode = parsed.mode === 'normal' || parsed.mode === 'mini' || parsed.mode === 'edge'
        ? parsed.mode
        : undefined
      const edge = parsed.edge === 'left' || parsed.edge === 'right' || parsed.edge === 'top' || parsed.edge === 'bottom'
        ? parsed.edge
        : undefined
      const displayBounds = parseSavedBounds(parsed.displayBounds)
      const normalBounds = parseSavedBounds(parsed.normalBounds)
      return {
        x: parsed.x,
        y: parsed.y,
        width: finiteStateNumber(parsed.width) && parsed.width > 0 ? parsed.width : undefined,
        height: finiteStateNumber(parsed.height) && parsed.height > 0 ? parsed.height : undefined,
        ...(mode ? { mode } : {}),
        ...(edge ? { edge } : {}),
        ...(finiteStateNumber(parsed.displayId) ? { displayId: parsed.displayId } : {}),
        ...(displayBounds ? { displayBounds } : {}),
        ...(normalBounds ? { normalBounds } : {}),
      }
    }
  } catch {}
  return null
}

// Merges rather than overwrites: position and size are saved by different writers and must stay coherent
// (the window is bottom-anchored, so a y saved at one size is a different visible spot at another).
export function writeWindowState(state: Partial<PetWindowState>): void {
  const merged = { ...(readWindowState() ?? {}), ...state }
  if (typeof merged.x !== 'number' || typeof merged.y !== 'number') return
  writeTextAtomic(windowStatePath(), JSON.stringify(merged))
}
