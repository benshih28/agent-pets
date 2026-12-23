import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { parsePetBehaviorManifest, type SanitizedPetBehaviorManifest } from '../pet-behavior-manifest.ts'
import { sanitizePetId } from '../pet-id.ts'
import { PLUGIN_ARCHIVE_SKIN_IMAGE_MAX_BYTES } from '../plugin-registry.ts'
import { readRegularFileWithin, safeJoin } from '../regular-file.ts'
import { petAtlasGridFromSize } from '#shared/types/pet-atlas.ts'
import { createPluginSkinPetId } from '#shared/utils/pet-id.ts'
import { rasterContentType, readImageSize } from '#shared/utils/pet-sprite-validation.ts'
import type { IpcGroupHandlers } from './register.ts'

type PetSkinKind = 'person' | 'animal'
type PetSkinContribution = {
  id: string
  displayName: Record<string, string>
  spritesheet: string
  behaviorManifest?: unknown
  kind: PetSkinKind
}
type PluginPetContext = {
  enabled: boolean
  manifest: {
    name: Record<string, string>
    contributes: { skins?: PetSkinContribution[] }
  }
}
export type PetLoadItem = {
  id: string
  displayName: string
  folder: string
  builtIn: boolean
  behaviorManifest?: SanitizedPetBehaviorManifest
  pluginSkin?: {
    pluginId: string
    pluginName: string
    spriteUrl: string
    cacheKey: string
    kind: PetSkinKind
  }
}

export interface PetsIpcDependencies {
  builtinPetsPath(): string
  customPetsPath(): string
  pluginsEnabled(): boolean
  pluginContexts(): Iterable<[string, PluginPetContext]>
  enabledPluginRoot(pluginId: string): string | null
  locale(): string
  /** 每次安裝都不同；同版號重裝也要換掉快取的圖。 */
  pluginRevision(pluginId: string): string | undefined
}

export async function loadPets(deps: PetsIpcDependencies): Promise<PetLoadItem[]> {
  let builtin: PetLoadItem[] = []
  try {
    const raw = await fs.readFile(deps.builtinPetsPath(), 'utf-8')
    builtin = JSON.parse(raw).map((pet: Record<string, unknown>) => {
      const behaviorManifest = parsePetBehaviorManifest(pet.behaviorManifest)
      return {
        id: String(pet.id || ''),
        displayName: String(pet.displayName || pet.id || ''),
        folder: String(pet.folder || pet.id || ''),
        builtIn: true,
        ...(behaviorManifest ? { behaviorManifest } : {}),
      }
    })
  } catch {}

  const customBase = path.resolve(deps.customPetsPath(), 'custom')
  const custom: PetLoadItem[] = []
  try {
    const baseStat = await fs.lstat(customBase)
    if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) throw new Error('unsafe custom pet directory')
    const entries = await fs.readdir(customBase, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const safe = sanitizePetId(entry.name)
      if (!safe) continue
      const petJsonPath = safeJoin(customBase, safe, 'pet.json')
      if (!petJsonPath) continue
      try {
        const stat = await fs.lstat(petJsonPath)
        if (!stat.isFile() || stat.isSymbolicLink()) continue
        const petData = JSON.parse(await fs.readFile(petJsonPath, 'utf-8')) as Record<string, unknown>
        const behaviorManifest = parsePetBehaviorManifest(petData.behaviorManifest)
        custom.push({
          id: String(petData.id || safe),
          displayName: String(petData.displayName || safe),
          folder: safe,
          builtIn: false,
          ...(behaviorManifest ? { behaviorManifest } : {}),
        })
      } catch {}
    }
  } catch {}

  const pluginSkins: PetLoadItem[] = []
  if (deps.pluginsEnabled()) {
    const locale = deps.locale()
    for (const [pluginId, context] of deps.pluginContexts()) {
      if (!context.enabled) continue
      const root = deps.enabledPluginRoot(pluginId)
      if (!root) continue
      for (const skin of context.manifest.contributes.skins ?? []) {
        const id = createPluginSkinPetId(pluginId, skin.id)
        if (!id) continue
        const image = await readRegularFileWithin(root, skin.spritesheet, PLUGIN_ARCHIVE_SKIN_IMAGE_MAX_BYTES)
        if (!image || !rasterContentType(image)) continue
        const encodedPath = skin.spritesheet.split('/').map(segment => encodeURIComponent(segment)).join('/')
        const size = readImageSize(image)
        const behaviorManifest = parsePetBehaviorManifest(
          skin.behaviorManifest,
          size ? petAtlasGridFromSize(size.width, size.height) : undefined,
        )
        pluginSkins.push({
          id,
          displayName: skin.displayName[locale],
          folder: '',
          builtIn: false,
          ...(behaviorManifest ? { behaviorManifest } : {}),
          pluginSkin: {
            pluginId,
            pluginName: context.manifest.name[locale],
            spriteUrl: `agent-pets://plugin/${pluginId}/${encodedPath}`,
            cacheKey: `${pluginId}:${deps.pluginRevision(pluginId) ?? ''}:${skin.spritesheet}`,
            kind: skin.kind,
          },
        })
      }
    }
  }

  return [...builtin, ...custom, ...pluginSkins]
}

export function createPetsIpc(deps: PetsIpcDependencies): IpcGroupHandlers<'pets'> {
  return {
    loadPets: async () => {
      return await loadPets(deps)
    },
  }
}
