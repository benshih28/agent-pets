import { createHash } from 'node:crypto'
import { isValidPetId } from '#shared/utils/pet-id.ts'

export function hexDigest(value: string, length: number): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length)
}

export function petIdOr<T>(value: unknown, fallback: T): string | T {
  return isValidPetId(value, 128) ? value : fallback
}

export function replaceControlChars(value: string, replacement: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, replacement)
}
