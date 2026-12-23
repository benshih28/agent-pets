import * as fs from 'node:fs/promises'
import { DEFAULT_PET_ID, isValidRegularPetId } from '#shared/utils/pet-id.ts'
import { asRecord } from '#shared/utils/value-guards.ts'
import { safeJoin } from '../regular-file.ts'

export const AVAILABLE_PET_IDS_CACHE_MS = 5_000

export interface PetCatalogDeps {
  builtinPetsFile: string
  customPetsRoot(): string
  pluginSkinPetIds(): Iterable<string>
  now?: () => number
}

/** 目前可以使用的寵物：內建、使用者加入的，以及已啟用插件的外觀。 */
export interface PetCatalog {
  readonly builtinPetsFile: string
  builtinPetIds(): Promise<string[]>
  availableIds(): Promise<Set<string>>
  /** 每個 agent 事件都會查，所以短暫快取；使用者主動操作要用 `availableIds`。 */
  availableIdsCached(): Promise<Set<string>>
  invalidate(): void
}

export function createPetCatalog(deps: PetCatalogDeps): PetCatalog {
  const now = deps.now ?? (() => Date.now())
  let cache: { ids: Set<string>; expiresAt: number } | null = null
  let loading: Promise<Set<string>> | null = null

  async function builtinPetIds(): Promise<string[]> {
    const raw = JSON.parse(await fs.readFile(deps.builtinPetsFile, 'utf-8')) as unknown
    return Array.isArray(raw) ? raw.flatMap(pet => {
      const id = asRecord(pet)?.id
      return typeof id === 'string' ? [id] : []
    }) : []
  }

  async function customPetId(root: string, folder: string): Promise<string | null> {
    const file = safeJoin(root, folder, 'pet.json')
    if (!file) return null
    try {
      const stat = await fs.lstat(file)
      if (!stat.isFile()) return null
      const pet = JSON.parse(await fs.readFile(file, 'utf-8')) as { id?: unknown }
      return typeof pet.id === 'string' ? pet.id : folder
    } catch {
      return null
    }
  }

  async function customPetIds(): Promise<(string | null)[]> {
    const root = deps.customPetsRoot()
    const folders = (await fs.readdir(root, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && isValidRegularPetId(entry.name, 128))
    return Promise.all(folders.map(entry => customPetId(root, entry.name)))
  }

  async function availableIds(): Promise<Set<string>> {
    const [builtin, custom] = await Promise.all([builtinPetIds().catch(() => []), customPetIds().catch(() => [])])
    const regular = [...builtin, ...custom].filter((id): id is string => isValidRegularPetId(id, 128))
    return new Set([...regular, ...deps.pluginSkinPetIds(), DEFAULT_PET_ID])
  }

  async function availableIdsCached(): Promise<Set<string>> {
    if (cache && cache.expiresAt > now()) return cache.ids
    if (loading) return loading
    const current = availableIds()
    loading = current
    try {
      const ids = await current
      // 讀取期間若被作廢，這份結果可能已過時，不能放進快取。
      if (loading === current) cache = { ids, expiresAt: now() + AVAILABLE_PET_IDS_CACHE_MS }
      return ids
    } finally {
      if (loading === current) loading = null
    }
  }

  return {
    builtinPetsFile: deps.builtinPetsFile,
    builtinPetIds,
    availableIds,
    availableIdsCached,
    invalidate: () => {
      cache = null
      loading = null
    },
  }
}
