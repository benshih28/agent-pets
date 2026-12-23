import * as nodePath from 'node:path'
import { parsePetBehaviorManifest } from '../pet-behavior-manifest.ts'
import { t as translate } from '../i18n.ts'
import { parsePetZip } from '../pet-import/kit.ts'
import { PET_IMPORT_TOKEN_PATTERN, type PetImportStaging } from '../pet-import/staging.ts'
import { MAX_PET_IMAGE_BYTES, MAX_PET_JSON_BYTES, MAX_PET_UNCOMPRESSED_BYTES, MAX_PET_ZIP_BYTES, MAX_PET_ZIP_ENTRIES } from '../pet-file-limits.ts'
import { sanitizePetId } from '../pet-id.ts'
import { safeJoin } from '../regular-file.ts'
import type { PetAssetError, PetAssetResult } from '#shared/types/pet-asset.ts'
import { PET_ATLAS_WALK_ROW } from '#shared/types/pet-atlas.ts'
import { detectSpriteAtlas, isSupportedRasterImage, validateSpriteSheet } from '#shared/utils/pet-sprite-validation.ts'
import type { PathPicker } from './path-picker.ts'
import type { IpcGroupHandlers } from './register.ts'

type FileSystemPort = Pick<typeof import('node:fs/promises'), 'lstat' | 'readFile' | 'writeFile' | 'rm'>

export interface PetAssetIpcDependencies {
  paths: PathPicker
  customPetsRoot(): string
  ensureDir(path: string): void | Promise<void>
  writeFileEnsured(path: string, contents: string | Uint8Array): void | Promise<void>
  petImport: Pick<PetImportStaging, 'stage' | 'commit' | 'cancel'>
  fs: FileSystemPort
}

const DONE: PetAssetResult = { ok: true, value: true }

function rejected(error: PetAssetError): { ok: false; error: PetAssetError } {
  return { ok: false, error }
}

export function createPetAssetIpc(deps: PetAssetIpcDependencies): IpcGroupHandlers<'petAssets'> {
  return {
    addCustomPet: async (_context, petData) => {
      if (!petData || typeof petData !== 'object') return false
      const data = petData as Record<string, unknown>
      const safeId = sanitizePetId(typeof data.id === 'string' ? data.id : '')
      if (!safeId) return false
      const customDir = safeJoin(deps.customPetsRoot(), 'custom', safeId)
      if (!customDir) return false

      await deps.ensureDir(customDir)
      const petJson = {
        id: safeId,
        displayName: String(data.displayName || safeId).slice(0, 64),
        description: translate('customPet'),
        spritesheetPath: 'spritesheet.webp',
        spriteVersionNumber: 2,
        kind: 'person',
      }
      await deps.writeFileEnsured(nodePath.join(customDir, 'pet.json'), JSON.stringify(petJson, null, 2))
      return true
    },

    renameCustomPet: async (_context, petId, newName) => {
      const safeId = sanitizePetId(petId)
      if (!safeId) return rejected('failed')
      if (typeof newName !== 'string' || newName.trim().length === 0) return rejected('failed')
      const customDir = safeJoin(deps.customPetsRoot(), 'custom', safeId)
      if (!customDir) return rejected('failed')
      const petJsonPath = safeJoin(customDir, 'pet.json')
      if (!petJsonPath) return rejected('failed')
      try {
        const stat = await deps.fs.lstat(petJsonPath)
        if (!stat.isFile() || stat.isSymbolicLink()) return rejected('failed')
        const petData = JSON.parse(await deps.fs.readFile(petJsonPath, 'utf-8'))
        petData.displayName = newName.trim().slice(0, 64)
        await deps.writeFileEnsured(petJsonPath, JSON.stringify(petData, null, 2))
        return DONE
      } catch {
        return rejected('failed')
      }
    },

    // 成功的意思是「目錄已經不在」，所以本來就不存在也算成功。
    removeCustomPet: async (_context, petId) => {
      const safeId = sanitizePetId(petId)
      if (!safeId) return rejected('failed')
      const customDir = safeJoin(deps.customPetsRoot(), 'custom', safeId)
      if (!customDir) return rejected('failed')
      try {
        const stat = await deps.fs.lstat(customDir)
        if (!stat.isDirectory() || stat.isSymbolicLink()) return rejected('failed')
        await deps.fs.rm(customDir, { recursive: true, force: true })
        return DONE
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT' ? DONE : rejected('failed')
      }
    },

    getCustomPetSprite: async (_context, petId) => {
      const safeId = sanitizePetId(petId)
      if (!safeId) return null
      const spritePath = safeJoin(deps.customPetsRoot(), 'custom', safeId, 'spritesheet.webp')
      if (!spritePath) return null
      try {
        const stat = await deps.fs.lstat(spritePath)
        if (stat.isFile() && !stat.isSymbolicLink()) {
          // The mtime versions the URL so a re-import never serves the cached sheet.
          const version = Number.isFinite(stat.mtimeMs) ? `?v=${Math.floor(stat.mtimeMs)}` : ''
          return `agent-pets://custom/${encodeURIComponent(safeId)}/spritesheet.webp${version}`
        }
      } catch {}
      return null
    },

    // Import is two-step: prepare stages the kit and returns a preview; commit installs it atomically after the user resolves any id conflict.
    prepareImportPetZip: async () => {
      const picked = await deps.paths.open({
        title: translate('pet.importZipTitle'),
        filters: [{ name: 'Pet sprite kit', extensions: ['zip'] }],
        properties: ['openFile'],
      })
      if (picked.status === 'failed') throw picked.error
      if (picked.status !== 'picked') return { ok: false, error: picked.status === 'no_window' ? 'No window available' : 'cancelled' }

      try {
        const zipPath = picked.path
        const zipStat = await deps.fs.lstat(zipPath)
        if (!zipStat.isFile() || zipStat.isSymbolicLink() || zipStat.size > MAX_PET_ZIP_BYTES) {
          return { ok: false, error: 'Zip must be a regular file no larger than 10 MB' }
        }
        const zipBuf = await deps.fs.readFile(zipPath)
        const parsed = parsePetZip(new Uint8Array(zipBuf.buffer, zipBuf.byteOffset, zipBuf.byteLength), {
          limits: {
            maxZipBytes: MAX_PET_ZIP_BYTES,
            maxEntries: MAX_PET_ZIP_ENTRIES,
            maxUncompressedBytes: MAX_PET_UNCOMPRESSED_BYTES,
            maxJsonBytes: MAX_PET_JSON_BYTES,
            maxImageBytes: MAX_PET_IMAGE_BYTES,
          },
          sanitizePetId,
          parsePetBehaviorManifest,
          isSupportedRasterImage,
        })
        if (!parsed.ok) return parsed
        return { ok: true, preview: await deps.petImport.stage(parsed.pet) }
      } catch {
        return { ok: false, error: 'Could not read this zip' }
      }
    },

    commitImportPetZip: async (_context, token, decision, expectedState) => {
      if (typeof token !== 'string' || !PET_IMPORT_TOKEN_PATTERN.test(token)) {
        return { ok: false, code: 'E_IMPORT_EXPIRED', error: 'This import preview has expired. Choose the zip again.' }
      }
      return deps.petImport.commit(token, decision, typeof expectedState === 'string' ? expectedState.slice(0, 64) : null)
    },

    cancelImportPetZip: async (_context, token) => {
      if (typeof token !== 'string' || !PET_IMPORT_TOKEN_PATTERN.test(token)) return false
      return deps.petImport.cancel(token)
    },

    importPetSprite: async (_context, petId, displayName) => {
      const safeId = sanitizePetId(petId)
      if (!safeId) return rejected('failed')
      const picked = await deps.paths.open({
        title: translate('pet.importSpriteTitle'),
        filters: [{ name: 'Images', extensions: ['webp', 'png', 'jpg'] }],
        properties: ['openFile'],
      })
      if (picked.status === 'failed') throw picked.error
      if (picked.status !== 'picked') return rejected(picked.status === 'no_window' ? 'failed' : picked.status)
      const src = picked.path
      const sourceStat = await deps.fs.lstat(src)
      if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) return rejected('invalid_image')
      if (sourceStat.size > MAX_PET_IMAGE_BYTES) return rejected('too_large')
      const sourceData = await deps.fs.readFile(src)
      if (sourceData.length > MAX_PET_IMAGE_BYTES) return rejected('too_large')
      if (!isSupportedRasterImage(sourceData)) return rejected('invalid_image')
      const sheetCheck = validateSpriteSheet(sourceData)
      if (!sheetCheck.ok) return rejected('invalid_image')
      const atlas = detectSpriteAtlas(sheetCheck.size)
      const customDir = safeJoin(deps.customPetsRoot(), 'custom', safeId)
      if (!customDir) return rejected('failed')
      await deps.ensureDir(customDir)
      const dest = nodePath.join(customDir, 'spritesheet.webp')
      await deps.writeFileEnsured(dest, sourceData)
      const petJson = {
        id: safeId,
        displayName: String(displayName || safeId).slice(0, 64),
        description: translate('customPet'),
        spritesheetPath: 'spritesheet.webp',
        spriteVersionNumber: atlas.version,
        kind: 'person',
        ...(atlas.version === 2 ? { behaviorManifest: { walk: { row: PET_ATLAS_WALK_ROW } } } : {}),
      }
      await deps.writeFileEnsured(nodePath.join(customDir, 'pet.json'), JSON.stringify(petJson, null, 2))
      return { ok: true, value: `agent-pets://custom/${encodeURIComponent(safeId)}/spritesheet.webp` }
    },
  }
}
