export type PetWindowMode = 'normal' | 'mini' | 'edge'
export type PetEdge = 'left' | 'right' | 'top' | 'bottom'

export const EDGE_HOVER_EXPAND_MS = 200

export type PetWindowModeState =
  | { mode: Exclude<PetWindowMode, 'edge'>; edge?: never }
  | { mode: 'edge'; edge: PetEdge }

export function normalizePetWindowModeState(value: unknown): PetWindowModeState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { mode: 'normal' }
  }
  const raw = value as Record<string, unknown>
  if (raw.mode !== 'normal' && raw.mode !== 'mini' && raw.mode !== 'edge') {
    return { mode: 'normal' }
  }
  const edge = raw.edge === 'left' || raw.edge === 'right' || raw.edge === 'top' || raw.edge === 'bottom'
    ? raw.edge
    : undefined
  if (raw.mode !== 'edge') return { mode: raw.mode }
  return edge ? { mode: raw.mode, edge } : { mode: 'normal' }
}
