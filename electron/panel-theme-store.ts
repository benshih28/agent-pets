import * as path from 'node:path'
import { RecoverableJsonFile, type ParsedJson } from './storage/json-file.ts'
import {
  PANEL_THEME_FITS,
  PANEL_THEME_MODES,
  PANEL_THEME_POSITIONS,
  PANEL_THEME_USER_BLURS,
  type PanelThemeMode,
  type PanelThemeRef,
  type PanelThemeStoreData,
  type PanelThemeStoredUserImage,
  type PanelThemeUserImageOptions,
} from '#shared/types/panel-theme.ts'
import { PANEL_THEME_OVERLAY_CEILING } from '#shared/panel-theme/panel-themes.ts'
import { isPanelThemeOwnerId } from '#shared/types/panel-theme-user.ts'
import { isRecord } from '#shared/utils/value-guards.ts'
import { PANEL_THEME_USER_IMAGE_MAX_BYTES, PANEL_THEME_USER_IMAGE_MAX_SIDE } from '#shared/panel-theme/panel-themes.ts'

export const PANEL_THEME_STORE_FILENAME = 'panel-theme.json'
export const PANEL_THEME_STORE_MAX_BYTES = 64 * 1024
export const PANEL_THEME_MAX_USER_IMAGES = 64

const THEME_ID = /^[a-z0-9-]{1,32}$/
export const PANEL_THEME_USER_IMAGE_FILE = /^[0-9a-f]{64}\.(?:png|jpg|webp)$/
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export class PanelThemeStoreFileError extends Error {
  readonly code = 'unsafe_file'

  constructor() {
    super('Panel theme store file is unsafe')
    this.name = 'PanelThemeStoreFileError'
  }
}

export function emptyPanelThemeStoreData(): PanelThemeStoreData {
  return { version: 1, slots: { light: null, dark: null }, userImages: {} }
}

export function isPanelThemeRef(value: unknown): value is PanelThemeRef {
  return isRecord(value) && Object.keys(value).length === 2
    && isPanelThemeOwnerId(value.pluginId)
    && typeof value.themeId === 'string' && THEME_ID.test(value.themeId)
}

export function isPanelThemeDim(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= minimum && value <= PANEL_THEME_OVERLAY_CEILING
    && /^0\.\d{1,2}$/.test(String(value))
}

export function isPanelThemeUserImageOptions(value: unknown, minimumDim: number): value is PanelThemeUserImageOptions {
  if (!isRecord(value) || Object.keys(value).some(key => !['fit', 'position', 'dim', 'blur'].includes(key))) return false
  return (PANEL_THEME_FITS as readonly unknown[]).includes(value.fit)
    && (PANEL_THEME_POSITIONS as readonly unknown[]).includes(value.position)
    && isPanelThemeDim(value.dim, minimumDim)
    && (PANEL_THEME_USER_BLURS as readonly unknown[]).includes(value.blur)
}

function isPanelThemeMode(value: string): value is PanelThemeMode {
  return (PANEL_THEME_MODES as readonly string[]).includes(value)
}

function parseStoredImage(value: unknown): PanelThemeStoredUserImage | null {
  if (!isRecord(value)) return null
  const { file, type, width, height, bytes, importedAt } = value
  if (typeof file !== 'string' || !PANEL_THEME_USER_IMAGE_FILE.test(file)
    || typeof type !== 'string' || !IMAGE_TYPES.has(type)
    || typeof width !== 'number' || !Number.isSafeInteger(width) || width < 1 || width > PANEL_THEME_USER_IMAGE_MAX_SIDE
    || typeof height !== 'number' || !Number.isSafeInteger(height) || height < 1 || height > PANEL_THEME_USER_IMAGE_MAX_SIDE
    || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > PANEL_THEME_USER_IMAGE_MAX_BYTES
    || typeof importedAt !== 'string' || !ISO_8601.test(importedAt)
    || !isPanelThemeUserImageOptions({ fit: value.fit, position: value.position, dim: value.dim, blur: value.blur }, 0.5)) return null
  return {
    file,
    type: type as PanelThemeStoredUserImage['type'],
    width,
    height,
    bytes,
    importedAt,
    fit: value.fit as PanelThemeStoredUserImage['fit'],
    position: value.position as PanelThemeStoredUserImage['position'],
    dim: value.dim as number,
    blur: value.blur as PanelThemeStoredUserImage['blur'],
  }
}

export function parsePanelThemeStoreData(value: unknown): ParsedJson<PanelThemeStoreData> | null {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.slots) || !isRecord(value.userImages)) return null
  const data = emptyPanelThemeStoreData()
  let complete = true
  for (const mode of PANEL_THEME_MODES) {
    const slot = value.slots[mode]
    if (isPanelThemeRef(slot)) data.slots[mode] = { pluginId: slot.pluginId, themeId: slot.themeId }
    else if (slot !== null && slot !== undefined) complete = false
  }
  let count = 0
  for (const [pluginId, themes] of Object.entries(value.userImages)) {
    if (!isPanelThemeOwnerId(pluginId) || !isRecord(themes)) { complete = false; continue }
    for (const [themeId, modes] of Object.entries(themes)) {
      if (!THEME_ID.test(themeId) || !isRecord(modes)) { complete = false; continue }
      for (const [mode, raw] of Object.entries(modes)) {
        const image = parseStoredImage(raw)
        if (!isPanelThemeMode(mode) || !image || count >= PANEL_THEME_MAX_USER_IMAGES) { complete = false; continue }
        putImage(data, { pluginId, themeId, mode, image })
        count += 1
      }
    }
  }
  return { value: data, complete }
}

function cloneData(data: PanelThemeStoreData): PanelThemeStoreData {
  return structuredClone(data)
}

interface StoredImageEntry {
  pluginId: string
  themeId: string
  mode: PanelThemeMode
  image: PanelThemeStoredUserImage
}

function userImageEntries(data: PanelThemeStoreData): StoredImageEntry[] {
  return Object.entries(data.userImages).flatMap(([pluginId, themes]) =>
    Object.entries(themes).flatMap(([themeId, modes]) =>
      PANEL_THEME_MODES.flatMap((mode) => {
        const image = modes[mode]
        return image ? [{ pluginId, themeId, mode, image }] : []
      })))
}

function putImage(data: PanelThemeStoreData, { pluginId, themeId, mode, image }: StoredImageEntry): void {
  data.userImages[pluginId] ??= {}
  data.userImages[pluginId]![themeId] ??= {}
  data.userImages[pluginId]![themeId]![mode] = image
}

// 空掉的主題與插件節點一併移除。
function deleteImage(data: PanelThemeStoreData, { pluginId, themeId, mode }: Omit<StoredImageEntry, 'image'>): void {
  const themes = data.userImages[pluginId]!
  delete themes[themeId]![mode]
  if (Object.keys(themes[themeId]!).length === 0) delete themes[themeId]
  if (Object.keys(themes).length === 0) delete data.userImages[pluginId]
}

export interface PanelThemeStoreValidity {
  /** 已安裝但不一定已啟用的插件也算。 */
  modeExists(pluginId: string, themeId: string, mode: PanelThemeMode): boolean
  allowsUserImage(pluginId: string, themeId: string, mode: PanelThemeMode): boolean
  isInstalled(pluginId: string): boolean
}

export class PanelThemeStore {
  private readonly file: RecoverableJsonFile<PanelThemeStoreData>

  constructor(userDataDirectory: string) {
    if (!path.isAbsolute(userDataDirectory)) throw new TypeError('Panel theme store requires an absolute userData directory')
    this.file = new RecoverableJsonFile(path.join(userDataDirectory, PANEL_THEME_STORE_FILENAME), {
      maxBytes: PANEL_THEME_STORE_MAX_BYTES,
      parse: parsePanelThemeStoreData,
      empty: emptyPanelThemeStoreData,
      irregular: 'refuse',
      unsafeError: () => new PanelThemeStoreFileError(),
    })
  }

  /** 損毀或不安全的檔案一律視為全部內建。 */
  get(): PanelThemeStoreData {
    return cloneData(this.load())
  }

  isUnsafe(): boolean {
    this.load()
    return this.file.unsafe
  }

  setSlot(mode: PanelThemeMode, ref: PanelThemeRef | null): PanelThemeStoreData {
    const next = cloneData(this.load())
    next.slots[mode] = ref ? { pluginId: ref.pluginId, themeId: ref.themeId } : null
    this.persist(next)
    return cloneData(next)
  }

  getUserImage(ref: PanelThemeRef, mode: PanelThemeMode): PanelThemeStoredUserImage | null {
    const image = this.load().userImages[ref.pluginId]?.[ref.themeId]?.[mode]
    return image ? { ...image } : null
  }

  /** 回傳被取代的檔名（若有）。 */
  setUserImage(ref: PanelThemeRef, mode: PanelThemeMode, image: PanelThemeStoredUserImage): string | null {
    const next = cloneData(this.load())
    const previous = next.userImages[ref.pluginId]?.[ref.themeId]?.[mode]
    if (!previous && userImageEntries(next).length >= PANEL_THEME_MAX_USER_IMAGES) throw new RangeError('too many stored panel theme images')
    putImage(next, { pluginId: ref.pluginId, themeId: ref.themeId, mode, image: { ...image } })
    this.persist(next)
    return previous && previous.file !== image.file ? previous.file : null
  }

  updateUserImageOptions(ref: PanelThemeRef, mode: PanelThemeMode, options: PanelThemeUserImageOptions): boolean {
    const next = cloneData(this.load())
    const image = next.userImages[ref.pluginId]?.[ref.themeId]?.[mode]
    if (!image) return false
    Object.assign(image, { fit: options.fit, position: options.position, dim: options.dim, blur: options.blur })
    this.persist(next)
    return true
  }

  clearUserImage(ref: PanelThemeRef, mode: PanelThemeMode): string | null {
    const next = cloneData(this.load())
    const image = next.userImages[ref.pluginId]?.[ref.themeId]?.[mode]
    if (!image) return null
    deleteImage(next, { pluginId: ref.pluginId, themeId: ref.themeId, mode })
    this.persist(next)
    return image.file
  }

  removePlugin(pluginId: string): boolean {
    if (!isPanelThemeOwnerId(pluginId)) throw new TypeError('Plugin id is invalid')
    const current = this.load()
    const next = cloneData(current)
    let changed = false
    for (const mode of PANEL_THEME_MODES) {
      if (next.slots[mode]?.pluginId === pluginId) {
        next.slots[mode] = null
        changed = true
      }
    }
    if (next.userImages[pluginId]) {
      delete next.userImages[pluginId]
      changed = true
    }
    if (changed) this.persist(next)
    return changed
  }

  /** 停用的插件保留一切。回傳不再被引用的 `pluginId/file` 路徑。 */
  prune(validity: PanelThemeStoreValidity): string[] {
    const current = this.load()
    const next = cloneData(current)
    let changed = false
    for (const mode of PANEL_THEME_MODES) {
      const slot = next.slots[mode]
      if (slot && (!validity.isInstalled(slot.pluginId) || !validity.modeExists(slot.pluginId, slot.themeId, mode))) {
        next.slots[mode] = null
        changed = true
      }
    }
    const removed: string[] = []
    for (const entry of userImageEntries(next)) {
      if (validity.isInstalled(entry.pluginId) && validity.allowsUserImage(entry.pluginId, entry.themeId, entry.mode)) continue
      deleteImage(next, entry)
      removed.push(`${entry.pluginId}/${entry.image.file}`)
      changed = true
    }
    if (changed) this.persist(next)
    const stillReferenced = this.referencedFiles()
    return removed.filter(file => !stillReferenced.has(file))
  }

  /** 引用清單可能不完整時，不能拿它來判斷哪些圖片沒人用。 */
  mayMissReferences(): boolean {
    this.load()
    return this.file.mayMissData()
  }

  referencedFiles(): Set<string> {
    return new Set(userImageEntries(this.load()).map(entry => `${entry.pluginId}/${entry.image.file}`))
  }

  private load(): PanelThemeStoreData {
    return this.file.get()
  }

  private persist(value: PanelThemeStoreData): void {
    this.file.write(cloneData(value))
  }
}
