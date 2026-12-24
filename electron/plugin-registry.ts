import { inheritsStoredData, newDataEgress } from '#shared/utils/plugin-host-data.ts'
import { readClock } from './read-clock.ts'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { CodedError } from './coded-error.ts'
import { isPathInside } from './path-inside.ts'
import { writeFileAtomicSync } from './storage/atomic-file-write.ts'
import { renameSyncWithRetry } from './storage/fs-rename.ts'
import { zipSync } from 'fflate'
import { guardArchive } from './archive-guard.ts'
import { parsePluginManifest } from './plugin-manifest.ts'
import { rasterImageTypeIn, type RasterImageType } from '#shared/utils/raster-image.ts'
import { checkPanelThemePackagedImage, isWoff2, panelThemeAssetPaths, PANEL_THEME_FONT_MAX_BYTES, PANEL_THEME_IMAGE_MAX_BYTES } from '#shared/panel-theme/panel-themes.ts'
import { verifyPluginSignature } from './plugin-signature.ts'
import { comparePluginSemver } from './plugin-catalog.ts'
import type { PluginInstallKind, PluginInstallPlan, PluginManifest, PluginRuntimeState } from '#shared/types/plugin.ts'
import type { PluginRegistryError } from '#shared/types/ipc.ts'
import { isPluginId, isKeyFingerprint, isSemverCore } from '#shared/types/id-patterns.ts'
import { isRecord } from '#shared/utils/value-guards.ts'
import { PLUGIN_STORAGE_DIRECTORY_NAMES, pluginStorageDirectoryName } from './plugin-storage-directory.ts'
import { grantedPermissionUnits } from '#shared/utils/plugin-permission-units.ts'
import { isErrorCode, readRegularJson, setAsideCorruptFile } from './storage/json-file.ts'
import { ensureRealDirectory, isRealDirectory, isRedirected } from './storage/directory.ts'
import { readRegularBytes } from './storage/regular-bytes.ts'

export const PLUGIN_ARCHIVE_MAX_BYTES = 5 * 1024 * 1024
export const PLUGIN_ARCHIVE_SKIN_MAX_BYTES = 25 * 1024 * 1024
export const PLUGIN_ARCHIVE_SKIN_IMAGE_MAX_BYTES = 20 * 1024 * 1024
export const PLUGIN_ARCHIVE_MAX_FILES = 64
export const PLUGIN_REGISTRY_FILENAME = 'registry.json'
/** 等待確認的安裝計畫把檔案留在記憶體裡；超過總量就丟掉最舊的。至少要容得下一個最大的套件。 */
export const PLUGIN_PENDING_PLANS_MAX_BYTES = 2 * PLUGIN_ARCHIVE_SKIN_MAX_BYTES

export interface PluginRegistryEntry {
  id: string
  currentVersion: string
  status: PluginRuntimeState
  installedAt: number
  grantedPermissions: unknown
  signatureStatus?: 'unsigned' | 'valid' | 'unverified'
  signatureFingerprint?: string
  trustedKeyFingerprint?: string
}

/** 清單裡有這個插件，但這版看不懂它的紀錄：不能執行，也不能當成沒安裝。 */
export interface UnreadablePluginEntry {
  id: string
  status: 'unreadable'
}

export type PluginInventoryItem = PluginRegistryEntry | UnreadablePluginEntry

export function isReadableEntry(item: PluginInventoryItem): item is PluginRegistryEntry {
  return item.status !== 'unreadable'
}

export type { PluginRegistryError } from '#shared/types/ipc.ts'

export type PluginRegistryResult<T> = { ok: true; value: T } | { ok: false; error: PluginRegistryError; diagnostic?: string }

interface PreparedPlan {
  publicPlan: PluginInstallPlan
  /** 不相容的計畫沒有可安裝的內容。 */
  payload: { manifest: PluginManifest; files: Map<string, Uint8Array>; sourceFolder?: string } | null
  bytes: number
  createdAt: number
}

export type PluginRegistryInstallResult = PluginRegistryResult<PluginRegistryEntry> & { sourceFolder?: string }

type UnkeyedPlan<Plan = PluginInstallPlan> = Plan extends unknown ? Omit<Plan, 'token'> : never

const ALLOWED_EXTENSIONS = ['.js', '.json', '.png', '.webp', '.html', '.css', '.woff2'] as const
const PLAN_TTL_MS = 10 * 60 * 1_000
const REGISTRY_MAX_BYTES = 1024 * 1024

const RUNTIME_STATES: readonly unknown[] = ['installed', 'enabled', 'disabled_crashed', 'incompatible'] satisfies PluginRuntimeState[]

function isRuntimeState(value: unknown): value is PluginRuntimeState {
  return RUNTIME_STATES.includes(value)
}

/** 已信任的簽章指紋；舊版紀錄沒有 `trustedKeyFingerprint`，以驗證通過的簽章指紋代替。 */
export function trustedKeyOf(
  entry: Pick<PluginRegistryEntry, 'signatureStatus' | 'signatureFingerprint' | 'trustedKeyFingerprint'> | undefined,
): string | undefined {
  return entry?.trustedKeyFingerprint ?? (entry?.signatureStatus === 'valid' ? entry.signatureFingerprint : undefined)
}

// 比寵物 spritesheet 的白名單窄，不含 JPEG。
const PLUGIN_ARCHIVE_RASTER_TYPES: ReadonlySet<RasterImageType> = new Set(['image/png', 'image/webp'])

function hasRasterSignature(data: Uint8Array): boolean {
  return rasterImageTypeIn(data, PLUGIN_ARCHIVE_RASTER_TYPES) !== null
}

function unsafePath(message: string): CodedError<'filesystem_unsafe'> {
  return new CodedError('filesystem_unsafe', message)
}

// ELOOP 是 O_NOFOLLOW 或 symlink 迴圈回報的系統錯誤。
function isUnsafePathError(error: unknown): boolean {
  return isErrorCode(error, 'filesystem_unsafe') || isErrorCode(error, 'ELOOP')
}

function ensureDirectory(directory: string): void {
  ensureRealDirectory(directory, () => unsafePath('unsafe plugin directory'), { recursive: true })
}

function assertSafeExistingDirectory(directory: string): void {
  if (!isRealDirectory(directory)) throw unsafePath('unsafe plugin directory')
  if (isRedirected(directory)) throw unsafePath('plugin directory path is redirected')
}

// 只用在提交點之後與暫存目錄：刪不掉就留給下一次清掃，不影響已完成的操作。
function discardDirectory(directory: string): void {
  try {
    if (fs.lstatSync(directory).isDirectory()) fs.rmSync(directory, { recursive: true, force: true })
  } catch {}
}

function atomicWriteJson(filePath: string, value: unknown): void {
  const directory = path.dirname(filePath)
  ensureDirectory(directory)
  const temporaryPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
  const text = JSON.stringify(value, null, 2)
  if (Buffer.byteLength(text) > REGISTRY_MAX_BYTES) throw new RangeError('plugin registry would be too large to read back')
  writeFileAtomicSync(filePath, text, { temporaryPath, mode: 0o600 })
}

class CorruptRegistryError extends TypeError {}

interface RegistryFile {
  /** 檔案原文。寫入只換掉一個插件的紀錄，看不懂的項目因此原樣留著。 */
  raw: Record<string, unknown> & { plugins: Record<string, unknown> }
  entries: Record<string, PluginRegistryEntry>
}

function parseRegistryEntry(id: string, raw: unknown): PluginRegistryEntry | null {
  if (!isRecord(raw) || raw.id !== id || !isSemverCore(raw.currentVersion)
    || !Number.isSafeInteger(raw.installedAt)
    || !isRuntimeState(raw.status)) return null
  const signatureStatus = raw.signatureStatus === 'valid' || raw.signatureStatus === 'unverified'
    ? raw.signatureStatus
    : 'unsigned'
  return {
    id,
    currentVersion: raw.currentVersion,
    status: raw.status,
    installedAt: raw.installedAt as number,
    grantedPermissions: raw.grantedPermissions ?? {},
    signatureStatus,
    ...(isKeyFingerprint(raw.signatureFingerprint) ? { signatureFingerprint: raw.signatureFingerprint } : {}),
    ...(isKeyFingerprint(raw.trustedKeyFingerprint) ? { trustedKeyFingerprint: raw.trustedKeyFingerprint } : {}),
  }
}

// 移除途中的插件目錄；`<安裝時間>.` 是它原本屬於的那次安裝，舊版留下的沒有這段。
const REMOVING_DIRECTORY = /^\.(.+)\.removing-(?:(\d+)\.)?[^.]+$/
// 1.15.1 以前安裝到一半留下的目錄。
const LEGACY_BACKUP = /^\.backup-/
const LEGACY_LEFTOVER = /^\.(?:backup|staging)-/

type PluginInstallation = Pick<PluginRegistryEntry, 'currentVersion' | 'installedAt'>

const isCodeDirectory = (name: string): boolean => isSemverCore(name.replace(/-\d+$/, ''))
const isProgramDirectory = (name: string): boolean => isCodeDirectory(name) || LEGACY_LEFTOVER.test(name)

const ownDirectory = ({ currentVersion, installedAt }: PluginInstallation): string => `${currentVersion}-${installedAt}`

/**
 * 這次安裝的程式目錄：`<版本>-<安裝時間>`，沒有就是 `<版本>`（1.15.1 以前只有這種）。
 * 寫好之後不再更動，換成別的安裝只靠改清單。
 */
export function codeDirectoryOf(pluginDirectory: string, installation: PluginInstallation): string {
  const own = path.join(pluginDirectory, ownDirectory(installation))
  return isRealDirectory(own) ? own : path.join(pluginDirectory, installation.currentVersion)
}

/** 開一個還沒有任何清單紀錄指到的新目錄；只要重裝同版就不用 `<版本>`，因為它是目前這次安裝的位置。 */
function createCodeDirectory(pluginDirectory: string, installation: PluginInstallation, versionIsTaken: boolean): string {
  const own = path.join(pluginDirectory, ownDirectory(installation))
  if (!versionIsTaken) {
    const shared = path.join(pluginDirectory, installation.currentVersion)
    try {
      fs.mkdirSync(shared)
      return shared
    } catch {}
  }
  fs.mkdirSync(own)
  return own
}

/** 清單目前記的是哪一次安裝；看不懂的紀錄是 0。 */
function installationOf(entry: PluginRegistryEntry | undefined): string {
  return String(entry?.installedAt ?? 0)
}

/** 磁碟上可能裝著插件的 id；空目錄沒有東西可以失去，不算。 */
function pluginIdsOnDisk(pluginsDirectory: string): string[] {
  let names: string[]
  try {
    names = fs.readdirSync(pluginsDirectory)
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return []
    throw error
  }
  return [...new Set(names.flatMap(name => {
    const id = REMOVING_DIRECTORY.exec(name)?.[1] ?? name
    const directory = path.join(pluginsDirectory, name)
    return isPluginId(id) && isRealDirectory(directory) && fs.readdirSync(directory).length > 0 ? [id] : []
  }))]
}

/** 讀不到、損毀，或檔案不見但磁碟上還有插件時拋錯；回傳就代表清單是完整的。 */
function readRegistry(filePath: string): RegistryFile {
  const read = readRegularJson(filePath, REGISTRY_MAX_BYTES)
  if (read.status === 'missing') {
    if (pluginIdsOnDisk(path.dirname(filePath)).length > 0) throw new CorruptRegistryError('plugin registry is missing')
    return { raw: { plugins: {} }, entries: {} }
  }
  if (read.status === 'unsafe') throw read.error ?? unsafePath('unsafe plugin registry')
  const raw = read.status === 'ok' ? read.value : null
  if (!isRecord(raw) || !isRecord(raw.plugins)) throw new CorruptRegistryError('invalid plugin registry')
  const entries = Object.fromEntries(Object.keys(raw.plugins).flatMap(id => {
    const entry = isPluginId(id) ? parseRegistryEntry(id, (raw.plugins as Record<string, unknown>)[id]) : null
    return entry ? [[id, entry]] : []
  }))
  return { raw: { ...raw, plugins: raw.plugins }, entries }
}

function writeRegistryEntry(filePath: string, { raw }: RegistryFile, pluginId: string, entry: PluginRegistryEntry | null): void {
  const plugins = { ...raw.plugins }
  if (entry) plugins[pluginId] = entry
  else delete plugins[pluginId]
  atomicWriteJson(filePath, { ...raw, plugins })
}

function manifestFromUnsupportedApi(value: unknown): { id?: string; name?: PluginManifest['name']; version?: string; author?: string } {
  if (!isRecord(value)) return {}
  const id = isPluginId(value.id) ? value.id : undefined
  const version = isSemverCore(value.version) ? value.version : undefined
  const author = typeof value.author === 'string' && value.author.length <= 64 ? value.author : undefined
  const name = isRecord(value.name)
    && typeof value.name['zh-TW'] === 'string' && value.name['zh-TW'].length <= 48
    && typeof value.name['en-US'] === 'string' && value.name['en-US'].length <= 48
    ? { 'zh-TW': value.name['zh-TW'], 'en-US': value.name['en-US'] }
    : undefined
  return { ...(id ? { id } : {}), ...(name ? { name } : {}), ...(version ? { version } : {}), ...(author ? { author } : {}) }
}

export class PluginRegistry {
  private readonly pluginsDirectory: string
  private readonly registryPath: string
  private readonly now: () => number
  private readonly createToken: () => string
  private readonly plans = new Map<string, PreparedPlan>()
  private readonly lastInstalledAt = new Map<string, number>()

  constructor(userDataDirectory: string, options: { now?: () => number; createToken?: () => string } = {}) {
    if (!path.isAbsolute(userDataDirectory)) throw new TypeError('Plugin registry requires an absolute userData directory')
    let canonicalUserData: string
    try {
      const stat = fs.lstatSync(path.resolve(userDataDirectory))
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new TypeError('unsafe userData directory')
      canonicalUserData = fs.realpathSync(userDataDirectory)
    } catch {
      throw new TypeError('Plugin registry requires a safe userData directory')
    }
    this.pluginsDirectory = path.join(canonicalUserData, 'plugins')
    this.registryPath = path.join(this.pluginsDirectory, PLUGIN_REGISTRY_FILENAME)
    this.now = options.now ?? Date.now
    this.createToken = options.createToken ?? randomUUID
    this.sweepLeftovers()
  }

  /**
   * 讀不到、損毀或不完整時是 null；不是 null 時，沒列出的插件就確定沒有安裝。
   * 要依「沒安裝」刪東西的地方只能用這個。
   */
  read(): PluginInventoryItem[] | null {
    try {
      const { raw, entries } = readRegistry(this.registryPath)
      return Object.keys(raw.plugins).filter(isPluginId).map(id => (
        Object.hasOwn(entries, id) ? { ...entries[id]! } : { id, status: 'unreadable' }
      ))
    } catch {
      return null
    }
  }

  /** 只供顯示與查詢：看不懂的項目與讀不到都不會出現在這裡。 */
  list(): PluginRegistryEntry[] {
    return (this.read() ?? []).filter(isReadableEntry)
  }

  setStatus(pluginId: string, status: PluginRuntimeState): boolean {
    if (!isPluginId(pluginId) || !isRuntimeState(status)) return false
    try {
      const registry = readRegistry(this.registryPath)
      const current = registry.entries[pluginId]
      if (!current) return false
      writeRegistryEntry(this.registryPath, registry, pluginId, { ...current, status })
      return true
    } catch {
      return false
    }
  }

  planInstall(archive: Uint8Array): PluginRegistryResult<PluginInstallPlan> {
    return this.planInstallArchive(archive, false)
  }

  private planInstallArchive(archive: Uint8Array, developerMode: boolean, sourceFolder?: string): PluginRegistryResult<PluginInstallPlan> {
    if (!(archive instanceof Uint8Array) || archive.byteLength > PLUGIN_ARCHIVE_SKIN_MAX_BYTES) {
      return { ok: false, error: 'archive_too_large' }
    }
    const guarded = guardArchive(archive, {
      maxTotalBytes: PLUGIN_ARCHIVE_SKIN_MAX_BYTES,
      maxFileBytes: PLUGIN_ARCHIVE_SKIN_IMAGE_MAX_BYTES,
      maxFiles: PLUGIN_ARCHIVE_MAX_FILES,
      allowedExtensions: ALLOWED_EXTENSIONS,
      mode: 'strict',
    })
    if (!guarded.ok) return { ok: false, error: 'invalid_archive' }
    const signature = developerMode ? { status: 'unsigned' as const } : verifyPluginSignature(guarded.files)
    if (signature.status === 'invalid') return { ok: false, error: 'signature_invalid' }
    const manifestBytes = guarded.files.get('plugin.json')
    if (!manifestBytes || manifestBytes.byteLength > 256 * 1024) return { ok: false, error: 'invalid_manifest' }
    let rawManifest: unknown
    try {
      rawManifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)) as unknown
    } catch {
      return { ok: false, error: 'invalid_manifest' }
    }
    const parsed = parsePluginManifest(rawManifest)
    if (!parsed.ok) {
      if (parsed.error === 'unsupported_api_version') {
        const unsupported = manifestFromUnsupportedApi(rawManifest)
        return this.keepPlan({
          kind: 'incompatible',
          ...(unsupported.id ? { pluginId: unsupported.id } : {}),
          ...(unsupported.name ? { name: unsupported.name } : {}),
          ...(unsupported.version ? { version: unsupported.version } : {}),
          ...(unsupported.author ? { author: unsupported.author } : {}),
          addedPermissions: [],
          requiresReconsent: false,
          signatureStatus: signature.status,
          ...(signature.status === 'valid' ? { signatureFingerprint: signature.fingerprint } : {}),
          signatureChange: developerMode ? 'developer-unverified' : 'unchanged',
          requiresSignatureConfirmation: false,
          developerMode,
        }, null)
      }
      if (parsed.error === 'invalid_panel_theme') {
        return {
          ok: false,
          error: 'invalid_panel_theme',
          ...(developerMode && parsed.diagnostic ? { diagnostic: parsed.diagnostic } : {}),
        }
      }
      return { ok: false, error: 'invalid_manifest' }
    }
    const manifest = parsed.manifest
    const skinPaths = new Set((manifest.contributes.skins ?? []).map(skin => skin.spritesheet))
    const themeAssets = panelThemeAssetPaths(manifest.contributes.panelThemes)
    const assetPackage = skinPaths.size > 0 || themeAssets.images.size > 0 || themeAssets.fonts.size > 0
    const totalBytes = [...guarded.files.values()].reduce((total, bytes) => total + bytes.byteLength, 0)
    const archiveLimit = assetPackage ? PLUGIN_ARCHIVE_SKIN_MAX_BYTES : PLUGIN_ARCHIVE_MAX_BYTES
    if (totalBytes > archiveLimit || (archive.byteLength > PLUGIN_ARCHIVE_MAX_BYTES && !assetPackage)) {
      return { ok: false, error: 'archive_too_large' }
    }
    for (const [name, bytes] of guarded.files) {
      const fileLimit = skinPaths.has(name) ? PLUGIN_ARCHIVE_SKIN_IMAGE_MAX_BYTES
        : themeAssets.images.has(name) ? PANEL_THEME_IMAGE_MAX_BYTES
          : themeAssets.fonts.has(name) ? PANEL_THEME_FONT_MAX_BYTES
            : PLUGIN_ARCHIVE_MAX_BYTES
      if (bytes.byteLength > fileLimit) return { ok: false, error: 'archive_too_large' }
      if (path.posix.extname(name).toLowerCase() === '.woff2' && !themeAssets.fonts.has(name)) {
        return { ok: false, error: 'invalid_panel_theme', ...(developerMode ? { diagnostic: 'panelThemes: a packaged .woff2 is not referenced by any fonts[].src' } : {}) }
      }
    }
    for (const fontPath of themeAssets.fonts) {
      const font = guarded.files.get(fontPath)
      if (!font || !isWoff2(font)) {
        return { ok: false, error: 'invalid_panel_theme', ...(developerMode ? { diagnostic: 'panelThemes: a fonts[].src file is missing or is not WOFF2' } : {}) }
      }
    }
    for (const imagePath of themeAssets.images) {
      const image = guarded.files.get(imagePath)
      const check = image ? checkPanelThemePackagedImage(image) : null
      if (!check?.ok) {
        const reason = !check ? 'is missing' : check.error === 'image_animated' ? 'is animated'
          : check.error === 'image_too_large' ? 'is too large (8 MiB, 4096 px per side, 8.39 MP)' : 'is not a static PNG/WebP of at least 64 px with orientation 1'
        return { ok: false, error: 'invalid_panel_theme', ...(developerMode ? { diagnostic: `panelThemes: a background image ${reason}` } : {}) }
      }
    }
    if (manifest.entry && !guarded.files.has(manifest.entry)) return { ok: false, error: 'missing_entry' }
    for (const skin of manifest.contributes.skins ?? []) {
      const spritesheet = guarded.files.get(skin.spritesheet)
      if (!spritesheet) return { ok: false, error: 'invalid_manifest' }
      if (spritesheet.byteLength > PLUGIN_ARCHIVE_SKIN_IMAGE_MAX_BYTES || !hasRasterSignature(spritesheet)) {
        return { ok: false, error: 'invalid_manifest' }
      }
    }
    if (manifest.icon) {
      const icon = guarded.files.get(manifest.icon)
      if (!icon) return { ok: false, error: 'missing_icon' }
      if (!hasRasterSignature(icon)) return { ok: false, error: 'invalid_icon' }
    }
    if (manifest.contributes.panelView) {
      const entry = manifest.contributes.panelView.entry
      if (!guarded.files.has(entry)) return { ok: false, error: 'missing_panel_entry' }
    }
    const panelDirectory = manifest.contributes.panelView
      ? path.posix.dirname(manifest.contributes.panelView.entry)
      : null
    for (const name of guarded.files.keys()) {
      if (path.posix.extname(name).toLowerCase() === '.html' && path.posix.dirname(name) !== panelDirectory) {
        return { ok: false, error: 'invalid_html_location' }
      }
    }

    let existing: PluginRegistryEntry | undefined
    let unknownOwner: boolean
    try {
      const { raw, entries } = readRegistry(this.registryPath)
      existing = entries[manifest.id]
      unknownOwner = !existing && Object.hasOwn(raw.plugins, manifest.id)
    } catch {
      return { ok: false, error: 'registry_unavailable' }
    }
    const comparison = existing ? comparePluginSemver(manifest.version, existing.currentVersion) ?? 0 : 1
    const kind: PluginInstallKind = !existing
      ? 'new'
      : comparison > 0 ? 'update'
        : comparison < 0 ? 'downgrade' : 'reinstall'
    const requestedPermissions = grantedPermissionUnits(manifest)
    const grantedPermissions = isRecord(existing?.grantedPermissions) && Array.isArray(existing.grantedPermissions.units)
      ? existing.grantedPermissions.units.filter((value): value is string => typeof value === 'string')
      : []
    const addedPermissions = requestedPermissions.filter(value => !grantedPermissions.includes(value))
    const storedData = path.join(this.pluginsDirectory, manifest.id, pluginStorageDirectoryName(manifest), 'storage.json')
    const hasStoredData = inheritsStoredData(requestedPermissions, grantedPermissions) || fs.existsSync(storedData)
    const dataEgress = newDataEgress(requestedPermissions, grantedPermissions, hasStoredData)
    const trustedFingerprint = trustedKeyOf(existing)
    const signatureChange = developerMode
      ? 'developer-unverified'
      // 留下的資料與授權屬於一個查不到簽章的插件，使用者要先確認才交給這個套件。
      : unknownOwner ? signature.status === 'valid' ? 'key-changed' : 'signed-to-unsigned'
      : signature.status === 'valid'
        ? !existing ? 'first-trust'
          : !trustedFingerprint ? existing.signatureStatus === 'valid' ? 'key-changed' : 'unsigned-to-signed'
            : trustedFingerprint === signature.fingerprint ? 'unchanged' : 'key-changed'
        : existing?.signatureStatus === 'valid' || trustedFingerprint ? 'signed-to-unsigned' : 'unchanged'
    const requiresSignatureConfirmation = unknownOwner || signatureChange === 'key-changed' || signatureChange === 'signed-to-unsigned'
    return this.keepPlan({
      kind,
      pluginId: manifest.id,
      name: manifest.name,
      version: manifest.version,
      author: manifest.author,
      ...(existing ? { previousVersion: existing.currentVersion } : {}),
      permissions: manifest.permissions,
      contributes: manifest.contributes,
      addedPermissions,
      requiresReconsent: Boolean(existing && addedPermissions.length > 0),
      ...(dataEgress ? { dataEgress } : {}),
      signatureStatus: signature.status,
      ...(signature.status === 'valid' ? { signatureFingerprint: signature.fingerprint } : {}),
      ...(trustedFingerprint ? { previousTrustedFingerprint: trustedFingerprint } : {}),
      signatureChange,
      requiresSignatureConfirmation,
      developerMode,
    }, { manifest, files: guarded.files, ...(sourceFolder ? { sourceFolder } : {}) })
  }

  async planInstallDirectory(directory: string): Promise<PluginRegistryResult<PluginInstallPlan>> {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) return { ok: false, error: 'invalid_archive' }
    const root = path.resolve(directory)
    let rootReal: string
    try {
      const stat = await fs.promises.lstat(root)
      if (!stat.isDirectory() || stat.isSymbolicLink()) return { ok: false, error: 'filesystem_unsafe' }
      rootReal = await fs.promises.realpath(root)
    } catch {
      return { ok: false, error: 'invalid_archive' }
    }

    const files: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>
    let totalBytes = 0
    let fileCount = 0
    const collect = async (current: string, relativeDirectory: string): Promise<boolean> => {
      let entries: fs.Dirent[]
      try { entries = await fs.promises.readdir(current, { withFileTypes: true }) } catch { return false }
      for (const entry of entries) {
        const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
        const absolutePath = path.join(current, entry.name)
        let stat: fs.Stats
        try { stat = await fs.promises.lstat(absolutePath) } catch { return false }
        if (stat.isSymbolicLink()) return false
        if (stat.isDirectory()) {
          if (!await collect(absolutePath, relativePath)) return false
          continue
        }
        if (!stat.isFile()) return false
        fileCount += 1
        if (fileCount > PLUGIN_ARCHIVE_MAX_FILES || stat.size > PLUGIN_ARCHIVE_SKIN_IMAGE_MAX_BYTES) return false
        totalBytes += stat.size
        if (!Number.isSafeInteger(totalBytes) || totalBytes > PLUGIN_ARCHIVE_SKIN_MAX_BYTES) return false
        try {
          const read = await readRegularBytes(absolutePath, PLUGIN_ARCHIVE_SKIN_IMAGE_MAX_BYTES)
          if (read.status !== 'ok' || !isPathInside(rootReal, await fs.promises.realpath(absolutePath))) return false
          files[relativePath] = read.bytes
        } catch {
          return false
        }
      }
      return true
    }

    if (!await collect(rootReal, '') || fileCount === 0) return { ok: false, error: 'invalid_archive' }
    try {
      const archive = zipSync(files, { level: 0 })
      return this.planInstallArchive(archive, true, directory)
    } catch {
      return { ok: false, error: 'invalid_archive' }
    }
  }

  /** 查詢尚未過期的計畫。 */
  plan(planToken: string): PluginInstallPlan | null {
    return this.getPlan(planToken)?.publicPlan ?? null
  }

  install(planToken: string, acceptAdditionalPermissions = false, acceptSignatureChange = false): PluginRegistryInstallResult {
    const prepared = this.getPlan(planToken)
    if (!prepared) return { ok: false, error: 'plan_not_found' }
    if (!prepared.payload) return { ok: false, error: 'incompatible' }
    if (prepared.publicPlan.requiresReconsent && !acceptAdditionalPermissions) {
      return { ok: false, error: 'permission_reconsent_required' }
    }
    if (prepared.publicPlan.requiresSignatureConfirmation && !acceptSignatureChange) {
      return { ok: false, error: 'signature_confirmation_required' }
    }
    const { manifest, files, sourceFolder } = prepared.payload
    const pluginId = manifest.id
    const now = readClock(this.now)
    if (now === null) return { ok: false, error: 'install_failed' }
    const pluginDirectory = path.join(this.pluginsDirectory, pluginId)
    let created = ''
    let entry: PluginRegistryEntry
    this.sweepLeftovers()
    try {
      ensureDirectory(this.pluginsDirectory)
      assertSafeExistingDirectory(this.pluginsDirectory)
      const registry = readRegistry(this.registryPath)
      const previousEntry = registry.entries[pluginId]
      // 規劃之後紀錄才變得看不懂：使用者還沒確認過要交給這個套件。
      if (!previousEntry && Object.hasOwn(registry.raw.plugins, pluginId) && !prepared.publicPlan.requiresSignatureConfirmation) {
        return { ok: false, error: 'plan_not_found' }
      }
      // 上一次移除還沒復原（檔案被占用）時裝新的，會把保留的資料留在殘留目錄裡。
      if (this.isHalfRemoved(pluginId, previousEntry)) return { ok: false, error: 'install_failed' }
      // 先有清單才有插件目錄：第一次安裝中斷後，才不會被看成清單遺失。
      if (!fs.existsSync(this.registryPath)) atomicWriteJson(this.registryPath, registry.raw)
      ensureDirectory(pluginDirectory)
      assertSafeExistingDirectory(pluginDirectory)
      const installation = { currentVersion: manifest.version, installedAt: this.nextInstalledAt(pluginId, now, previousEntry) }
      while (fs.lstatSync(path.join(pluginDirectory, ownDirectory(installation)), { throwIfNoEntry: false })) {
        installation.installedAt = this.nextInstalledAt(pluginId, now, previousEntry)
      }
      const versionIsTaken = previousEntry ? previousEntry.currentVersion === manifest.version : Object.hasOwn(registry.raw.plugins, pluginId)
      const codeDirectory = createCodeDirectory(pluginDirectory, installation, versionIsTaken)
      created = codeDirectory
      for (const [relativePath, bytes] of files) {
        const output = path.resolve(codeDirectory, relativePath)
        if (!isPathInside(codeDirectory, output)) throw unsafePath('unsafe plugin file path')
        ensureDirectory(path.dirname(output))
        fs.writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 })
      }
      const signatureFingerprint = prepared.publicPlan.developerMode
        ? undefined
        : prepared.publicPlan.signatureStatus === 'valid' ? prepared.publicPlan.signatureFingerprint : undefined
      const trustedKeyFingerprint = signatureFingerprint ?? trustedKeyOf(previousEntry)
      entry = {
        id: pluginId,
        ...installation,
        status: 'installed',
        grantedPermissions: { units: grantedPermissionUnits(manifest) },
        signatureStatus: prepared.publicPlan.developerMode ? 'unverified' : prepared.publicPlan.signatureStatus ?? 'unsigned',
        ...(signatureFingerprint ? { signatureFingerprint } : {}),
        ...(trustedKeyFingerprint ? { trustedKeyFingerprint } : {}),
      }
      // 唯一的提交點：在這之前清單仍指著完整的舊程式，在這之後舊程式只是垃圾。
      writeRegistryEntry(this.registryPath, registry, pluginId, entry)
    } catch (error) {
      if (created) discardDirectory(created)
      return { ok: false, error: isUnsafePathError(error) ? 'filesystem_unsafe' : 'install_failed' }
    }
    this.plans.delete(planToken)
    this.attempt(() => this.sweepPluginDirectory(pluginDirectory, entry))
    return { ok: true, value: { ...entry }, ...(sourceFolder ? { sourceFolder } : {}) }
  }

  discardPlan(planToken: string): void {
    if (typeof planToken === 'string') this.plans.delete(planToken)
  }

  remove(pluginId: string, keepData: boolean): PluginRegistryResult<{ removed: true; keptData: boolean }> {
    if (!isPluginId(pluginId) || typeof keepData !== 'boolean') return { ok: false, error: 'plugin_not_found' }
    this.sweepLeftovers()
    let registry: RegistryFile
    try {
      registry = readRegistry(this.registryPath)
    } catch {
      return { ok: false, error: 'registry_unavailable' }
    }
    if (!Object.hasOwn(registry.raw.plugins, pluginId)) return { ok: false, error: 'plugin_not_found' }
    // 這時提交移除，要保留的資料會跟著殘留目錄一起被清掉。
    if (keepData && this.isHalfRemoved(pluginId, registry.entries[pluginId])) return { ok: false, error: 'install_failed' }
    const pluginDirectory = path.join(this.pluginsDirectory, pluginId)
    const removalDirectory = path.join(this.pluginsDirectory, `.${pluginId}.removing-${installationOf(registry.entries[pluginId])}.${this.createToken()}`)
    let movedPluginDirectory = false
    try {
      assertSafeExistingDirectory(this.pluginsDirectory)
      // 目錄已經不在，就只剩清單要改。
      if (fs.lstatSync(pluginDirectory, { throwIfNoEntry: false }) === undefined) {
        writeRegistryEntry(this.registryPath, registry, pluginId, null)
        return { ok: true, value: { removed: true, keptData: keepData } }
      }
      assertSafeExistingDirectory(pluginDirectory)
      for (const name of PLUGIN_STORAGE_DIRECTORY_NAMES) {
        if (!fs.existsSync(path.join(pluginDirectory, name))) continue
        const stat = fs.lstatSync(path.join(pluginDirectory, name))
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw unsafePath('unsafe plugin data directory')
      }
      // 要保留的資料從頭到尾不搬動，中斷在哪裡都還在原位；要刪的才整個移走，免得提交後沒刪完被當成保留的資料。
      if (!keepData) {
        renameSyncWithRetry(pluginDirectory, removalDirectory)
        movedPluginDirectory = true
      }
      writeRegistryEntry(this.registryPath, registry, pluginId, null)
    } catch (error) {
      if (movedPluginDirectory) {
        try { this.undoRemoval(pluginDirectory, removalDirectory) } catch {}
      }
      return { ok: false, error: isUnsafePathError(error) ? 'filesystem_unsafe' : 'install_failed' }
    }
    if (keepData) this.attempt(() => this.discardCode(pluginDirectory))
    else discardDirectory(removalDirectory)
    return { ok: true, value: { removed: true, keptData: keepData } }
  }

  /** 每次安裝都不同，即使在同一毫秒內移除再重裝；與版本一起就是這次安裝的身分。 */
  private nextInstalledAt(pluginId: string, now: number, previous: PluginRegistryEntry | undefined): number {
    const last = Math.max(previous?.installedAt ?? -1, this.lastInstalledAt.get(pluginId) ?? -1)
    const installedAt = Math.max(now, last + 1)
    this.lastInstalledAt.set(pluginId, installedAt)
    return installedAt
  }

  /** 搬回還不在原位的內容，不覆寫任何東西。程式碼最後搬：中斷時下一次清掃仍看得出還沒搬完。 */
  private undoRemoval(pluginDirectory: string, removalDirectory: string): void {
    ensureDirectory(pluginDirectory)
    const names = fs.readdirSync(removalDirectory).sort((left, right) => Number(isCodeDirectory(left)) - Number(isCodeDirectory(right)))
    for (const name of names) {
      if (!fs.existsSync(path.join(pluginDirectory, name))) renameSyncWithRetry(path.join(removalDirectory, name), path.join(pluginDirectory, name))
    }
    if (fs.readdirSync(removalDirectory).length === 0) fs.rmdirSync(removalDirectory)
  }

  /**
   * 清單損毀或遺失時，把磁碟上的每個插件登記成「看不懂」：不會執行，也不帶任何權限，
   * 使用者重新安裝並確認簽章後才恢復；暫時讀不到時不動。
   */
  private rebuildCorruptRegistry(): void {
    try {
      readRegistry(this.registryPath)
    } catch (error) {
      if (!(error instanceof CorruptRegistryError)) throw error
      const plugins = Object.fromEntries(pluginIdsOnDisk(this.pluginsDirectory).map(id => [id, { id }]))
      if (fs.existsSync(this.registryPath)) setAsideCorruptFile(this.registryPath)
      atomicWriteJson(this.registryPath, { plugins })
    }
  }

  // 只處理自己前綴的目錄，做到一半的操作以清單為準：清單已無該插件，移除就已提交，剩下的可以刪；還在就復原。
  // 刪不掉或搬不動的留給下一次。
  private sweepLeftovers(): void {
    try {
      assertSafeExistingDirectory(this.pluginsDirectory)
      this.rebuildCorruptRegistry()
      const { raw, entries } = readRegistry(this.registryPath)
      const names = fs.readdirSync(this.pluginsDirectory)
      for (const id of names) {
        const entry = isPluginId(id) ? entries[id] : undefined
        if (entry) this.attempt(() => this.sweepPluginDirectory(path.join(this.pluginsDirectory, id), entry))
        // 沒提交過的安裝；移除時保留的資料不動。
        else if (isPluginId(id) && !Object.hasOwn(raw.plugins, id)) this.attempt(() => this.discardCode(path.join(this.pluginsDirectory, id)))
      }
      for (const id of new Set(names.map(name => REMOVING_DIRECTORY.exec(name)?.[1]).filter(isPluginId))) {
        const removals = this.removals(id)
        if (!Object.hasOwn(raw.plugins, id)) {
          for (const { directory } of removals) discardDirectory(directory)
          continue
        }
        const entry = entries[id]
        // 只搬回屬於現在這次安裝的，否則已刪除的資料會復活；舊版沒寫是哪一次，只有唯一一個時才認得出來。
        const own = removals.find(removal => removal.installation === installationOf(entry))
          ?? (entry && removals.length === 1 && removals[0]!.installation === undefined ? removals[0] : undefined)
        if (own) this.attempt(() => {
          const pluginDirectory = path.join(this.pluginsDirectory, id)
          if (!this.hasCode(pluginDirectory, entry) && this.hasCode(own.directory, entry)) {
            this.undoRemoval(pluginDirectory, own.directory)
          }
        })
      }
    } catch {}
  }

  /** 這個插件沒做完的移除，與各自屬於哪一次安裝。 */
  private removals(pluginId: string): { directory: string; installation: string | undefined }[] {
    return fs.readdirSync(this.pluginsDirectory).flatMap(name => {
      const [, id, installation] = REMOVING_DIRECTORY.exec(name) ?? []
      return id === pluginId ? [{ directory: path.join(this.pluginsDirectory, name), installation }] : []
    })
  }

  /** 上一次移除做到一半，而且搬不回來：這次安裝的內容還在殘留目錄裡。 */
  private isHalfRemoved(pluginId: string, entry: PluginRegistryEntry | undefined): boolean {
    return this.removals(pluginId).some(({ directory, installation }) => installation === installationOf(entry) && this.hasCode(directory, entry))
  }

  /** 清單指到的程式還在時，其他程式目錄都是垃圾；刪不掉也不會被執行。 */
  private sweepPluginDirectory(pluginDirectory: string, entry: PluginRegistryEntry): void {
    if (!isRealDirectory(pluginDirectory)) return
    const names = fs.readdirSync(pluginDirectory)
    const current = path.basename(codeDirectoryOf(pluginDirectory, entry))
    if (!names.includes(current)) {
      const backups = names.filter(name => LEGACY_BACKUP.test(name))
      if (backups.length === 1) renameSyncWithRetry(path.join(pluginDirectory, backups[0]!), path.join(pluginDirectory, current))
      return
    }
    for (const name of names) {
      if (name !== current && isProgramDirectory(name)) discardDirectory(path.join(pluginDirectory, name))
    }
  }

  private discardCode(pluginDirectory: string): void {
    if (!isRealDirectory(pluginDirectory)) return
    for (const name of fs.readdirSync(pluginDirectory)) {
      if (isProgramDirectory(name)) discardDirectory(path.join(pluginDirectory, name))
    }
    if (fs.readdirSync(pluginDirectory).length === 0) fs.rmdirSync(pluginDirectory)
  }

  private hasCode(directory: string, entry: PluginRegistryEntry | undefined): boolean {
    if (!isRealDirectory(directory)) return false
    return entry ? isRealDirectory(codeDirectoryOf(directory, entry)) : fs.readdirSync(directory).some(isCodeDirectory)
  }

  private attempt(step: () => void): void {
    try { step() } catch {}
  }

  private keepPlan(publicPlan: UnkeyedPlan, payload: PreparedPlan['payload']): PluginRegistryResult<PluginInstallPlan> {
    const now = readClock(this.now)
    if (now === null) return { ok: false, error: 'install_failed' }
    const bytes = payload ? [...payload.files.values()].reduce((total, file) => total + file.byteLength, 0) : 0
    let held = bytes
    for (const [token, plan] of this.plans) {
      if (now - plan.createdAt > PLAN_TTL_MS) this.plans.delete(token)
      else held += plan.bytes
    }
    for (const [token, plan] of this.plans) {
      if (held <= PLUGIN_PENDING_PLANS_MAX_BYTES) break
      if (plan.bytes === 0) continue
      this.plans.delete(token)
      held -= plan.bytes
    }
    const token = this.createToken()
    const plan: PluginInstallPlan = { ...publicPlan, token }
    this.plans.set(token, { publicPlan: plan, payload, bytes, createdAt: now })
    return { ok: true, value: plan }
  }

  private getPlan(token: string): PreparedPlan | null {
    if (typeof token !== 'string' || token.length > 128) return null
    const plan = this.plans.get(token)
    if (!plan) return null
    const now = readClock(this.now)
    if (now === null || now - plan.createdAt > PLAN_TTL_MS) {
      this.plans.delete(token)
      return null
    }
    return plan
  }
}
