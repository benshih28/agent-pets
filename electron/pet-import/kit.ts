// 使用者給的 zip → 已驗證的寵物包；只處理記憶體裡的位元組，不碰磁碟。
import type { SanitizedPetBehaviorManifest } from '../pet-behavior-manifest.ts'
import { PET_ATLAS_WALK_ROW, type PetAtlasGrid } from '#shared/types/pet-atlas.ts'
import {
  SPRITE_ERROR_MESSAGES,
  detectSpriteAtlas,
  validateSpriteSheet,
  type SpriteAtlasInfo,
  type SpriteValidationError,
} from '#shared/utils/pet-sprite-validation.ts'
import { extractZipEntry, inspectZipArchive, type ZipInspectError } from '../zip-inspect.ts'
import type { PetImportWarning } from '#shared/types/pet-import.ts'
import { isRecord } from '#shared/utils/value-guards.ts'

export const SPRITE_FILE = 'spritesheet.webp'
export const PET_JSON_FILE = 'pet.json'
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g
// A 100x ratio above 1 MiB is a zip bomb, not a sprite kit.
export const PET_ZIP_MAX_COMPRESSION_RATIO = 100
export const PET_ZIP_RATIO_CHECK_MIN_BYTES = 1024 * 1024

export interface PetZipLimits {
  maxZipBytes: number
  maxEntries: number
  maxUncompressedBytes: number
  maxJsonBytes: number
  maxImageBytes: number
}

export interface ParsedPetKit {
  id: string
  displayName: string
  description: string
  kind: 'person' | 'animal'
  behaviorManifest?: SanitizedPetBehaviorManifest
  autoBehaviors: Array<'walk'>
  atlas: SpriteAtlasInfo
  warnings: PetImportWarning[]
  sprite: Uint8Array
}

export type ParsePetZipResult =
  | { ok: true; pet: ParsedPetKit }
  | { ok: false; error: string; code?: SpriteValidationError | 'E_ZIP' | 'E_JSON' }

const ZIP_ERROR_MESSAGES: Record<ZipInspectError, string> = {
  invalid_archive: 'Invalid zip archive',
  unsupported_archive: 'Zip uses an unsupported format (multi-disk, ZIP64 or unknown compression)',
  encrypted_entry: 'Zip contains encrypted entries',
  symlink_entry: 'Zip contains a symbolic link',
  invalid_name: 'Zip contains a file name that is not valid UTF-8',
  unsafe_path: 'Zip contains an unsafe or duplicate path',
  duplicate_path: 'Zip contains an unsafe or duplicate path',
  file_limit_exceeded: 'Zip contains too many entries',
  total_size_exceeded: 'Zip expands beyond the 25 MB safety limit',
  compression_ratio_exceeded: 'Zip compression ratio is too high to be a sprite kit',
  overlapping_entries: 'Invalid zip archive',
  checksum_mismatch: 'Zip entry is corrupted (CRC mismatch)',
}

function cleanText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.replace(CONTROL_CHARACTERS, '').trim().slice(0, maxLength) : ''
}

const utf8 = new TextDecoder('utf-8', { fatal: true })

export function parseUntrustedJson(bytes: Uint8Array): unknown {
  return JSON.parse(utf8.decode(bytes), (key, value) => (FORBIDDEN_JSON_KEYS.has(key) ? undefined : value))
}

function isIgnoredMetadata(path: string): boolean {
  const base = path.slice(path.lastIndexOf('/') + 1)
  return path.split('/').includes('__MACOSX') || base.startsWith('._')
}

const IMAGE_EXTENSION = /\.(webp|png|jpe?g)$/i
const PET_JSON_NAME = /(^|\/)pet\.json$/i

function directoryOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? '' : path.slice(0, slash + 1)
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

export interface ParsePetZipOptions {
  limits: PetZipLimits
  sanitizePetId(value: string): string | null
  parsePetBehaviorManifest(value: unknown, grid?: PetAtlasGrid): SanitizedPetBehaviorManifest | undefined
  isSupportedRasterImage(data: Uint8Array): boolean
  now?: () => number
}

// Only pet.json and the one selected image are inflated; every other entry is counted but never decompressed.
export function parsePetZip(zipBytes: Uint8Array, options: ParsePetZipOptions): ParsePetZipResult {
  const { limits } = options
  if (zipBytes.byteLength > limits.maxZipBytes) return { ok: false, error: 'Zip must be no larger than 10 MB' }
  const inspected = inspectZipArchive(zipBytes, {
    maxEntries: limits.maxEntries,
    maxTotalUncompressedBytes: limits.maxUncompressedBytes,
    maxCompressionRatio: PET_ZIP_MAX_COMPRESSION_RATIO,
    ratioCheckMinBytes: PET_ZIP_RATIO_CHECK_MIN_BYTES,
  })
  if (!inspected.ok) return { ok: false, code: 'E_ZIP', error: ZIP_ERROR_MESSAGES[inspected.error] }

  const files = inspected.entries.filter(entry => !entry.directory && !isIgnoredMetadata(entry.name))
  const petJsonEntries = files.filter(entry => PET_JSON_NAME.test(entry.name))
  if (petJsonEntries.length === 0) return { ok: false, error: 'No pet.json found in this zip' }
  if (petJsonEntries.length > 1) return { ok: false, error: 'Zip contains more than one pet.json' }
  const petJsonEntry = petJsonEntries[0]
  if (petJsonEntry.uncompressedSize > limits.maxJsonBytes) return { ok: false, error: 'pet.json exceeds the 256 KB safety limit' }

  // Same parser for inspection and extraction: only bytes the pre-scan validated are inflated.
  const jsonResult = extractZipEntry(zipBytes, petJsonEntry)
  if (!jsonResult.ok) return { ok: false, code: 'E_ZIP', error: ZIP_ERROR_MESSAGES[jsonResult.error] }
  const petJsonBytes = jsonResult.data

  let petData: unknown
  try {
    petData = parseUntrustedJson(petJsonBytes)
  } catch {
    return { ok: false, code: 'E_JSON', error: 'pet.json is not valid UTF-8 JSON' }
  }
  if (!isRecord(petData)) return { ok: false, code: 'E_JSON', error: 'pet.json must contain a JSON object' }

  const now = options.now ?? Date.now
  const declaredName = cleanText(petData.displayName, 64)
  const rawId = cleanText(petData.id, 128) || declaredName || `imported-${now()}`
  const safeId = options.sanitizePetId(rawId) || options.sanitizePetId(`pet-${now()}`)
  if (!safeId) return { ok: false, error: 'Could not derive a valid pet id' }

  const images = files.filter(entry => IMAGE_EXTENSION.test(entry.name))
  const petDirectory = directoryOf(petJsonEntry.name)
  const wantedBase = typeof petData.spritesheetPath === 'string' ? baseName(petData.spritesheetPath).toLowerCase() : null
  const spriteEntry =
    (wantedBase ? images.find(entry => entry.name.toLowerCase() === `${petDirectory}${wantedBase}`.toLowerCase()) : undefined)
    ?? (wantedBase ? images.find(entry => baseName(entry.name).toLowerCase() === wantedBase) : undefined)
    ?? images.find(entry => directoryOf(entry.name) === petDirectory)
    ?? images[0]
  if (!spriteEntry) return { ok: false, error: 'No spritesheet image found in this zip' }
  if (spriteEntry.uncompressedSize > limits.maxImageBytes) return { ok: false, error: 'Spritesheet exceeds the 20 MB safety limit' }

  const spriteResult = extractZipEntry(zipBytes, spriteEntry)
  if (!spriteResult.ok) return { ok: false, code: 'E_ZIP', error: ZIP_ERROR_MESSAGES[spriteResult.error] }
  const sprite = spriteResult.data
  if (!options.isSupportedRasterImage(sprite)) {
    return { ok: false, error: 'Spritesheet content is not a valid PNG, JPEG, or WebP image' }
  }
  // Header-only: dimensions are capped before anything decodes the image.
  const sheetCheck = validateSpriteSheet(sprite)
  if (!sheetCheck.ok) return { ok: false, code: sheetCheck.code, error: SPRITE_ERROR_MESSAGES[sheetCheck.code] }

  const atlas = detectSpriteAtlas(sheetCheck.size, petData.spriteVersionNumber)
  const warnings: PetImportWarning[] = [...atlas.warnings]
  const declared = options.parsePetBehaviorManifest(petData.behaviorManifest)
  const fitted = options.parsePetBehaviorManifest(petData.behaviorManifest, atlas)
  if (Object.keys(declared ?? {}).some(name => !Object.hasOwn(fitted ?? {}, name))) warnings.push('behavior-row-out-of-range')
  const behaviorManifest: SanitizedPetBehaviorManifest = { ...fitted }
  const autoBehaviors: Array<'walk'> = []
  // v1 不補：走路回退成閒置。
  if (atlas.version === 2 && !behaviorManifest.walk) {
    behaviorManifest.walk = { row: PET_ATLAS_WALK_ROW }
    autoBehaviors.push('walk')
  }
  const ignored = files.length - 2
  if (ignored > 0) warnings.push('ignored-entries')

  return {
    ok: true,
    pet: {
      id: safeId,
      displayName: declaredName || cleanText(rawId, 64) || safeId,
      description: cleanText(petData.description, 500) || 'Imported pet',
      kind: petData.kind === 'animal' ? 'animal' : 'person',
      ...(Object.keys(behaviorManifest).length > 0 ? { behaviorManifest } : {}),
      autoBehaviors,
      atlas,
      warnings,
      sprite,
    },
  }
}

export function petJsonFor(pet: Pick<ParsedPetKit, 'description' | 'kind' | 'behaviorManifest' | 'atlas'>, id: string, displayName: string): string {
  return JSON.stringify({
    id,
    displayName,
    description: pet.description,
    spritesheetPath: SPRITE_FILE,
    spriteVersionNumber: pet.atlas.version,
    kind: pet.kind,
    ...(pet.behaviorManifest ? { behaviorManifest: pet.behaviorManifest } : {}),
  }, null, 2)
}
