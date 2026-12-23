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
import { PLUGIN_STORAGE_DIRECTORY_NAMES } from './plugin-storage-directory.ts'
import { grantedPermissionUnits } from '#shared/utils/plugin-permission-units.ts'
import { isErrorCode, readRegularJson } from './storage/json-file.ts'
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
  writeFileAtomicSync(filePath, JSON.stringify(value, null, 2), { temporaryPath, mode: 0o600 })
}

function readRegistry(filePath: string): Record<string, PluginRegistryEntry> {
  const read = readRegularJson(filePath, REGISTRY_MAX_BYTES)
  if (read.status === 'missing') return {}
  if (read.status === 'unsafe') throw read.error ?? unsafePath('unsafe plugin registry')
  const value = read.status === 'ok' ? read.value : null
  if (!isRecord(value) || !isRecord(value.plugins)) throw new TypeError('invalid plugin registry')
  const entries: Record<string, PluginRegistryEntry> = {}
  for (const [id, raw] of Object.entries(value.plugins)) {
    if (!isPluginId(id) || !isRecord(raw) || raw.id !== id || !isSemverCore(raw.currentVersion)
      || !Number.isSafeInteger(raw.installedAt)
      || !isRuntimeState(raw.status)) {
      continue
    }
    const signatureStatus = raw.signatureStatus === 'valid' || raw.signatureStatus === 'unverified'
      ? raw.signatureStatus
      : 'unsigned'
    const signatureFingerprint = isKeyFingerprint(raw.signatureFingerprint)
      ? raw.signatureFingerprint
      : undefined
    const trustedKeyFingerprint = isKeyFingerprint(raw.trustedKeyFingerprint)
      ? raw.trustedKeyFingerprint
      : undefined
    entries[id] = {
      id,
      currentVersion: raw.currentVersion,
      status: raw.status,
      installedAt: raw.installedAt as number,
      grantedPermissions: raw.grantedPermissions ?? {},
      signatureStatus,
      ...(signatureFingerprint ? { signatureFingerprint } : {}),
      ...(trustedKeyFingerprint ? { trustedKeyFingerprint } : {}),
    }
  }
  return entries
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

  /** 讀不到時是 null。要依「沒安裝」刪東西的地方只能用這個，`list()` 分不出沒有插件與讀不到。 */
  read(): PluginRegistryEntry[] | null {
    try {
      return Object.values(readRegistry(this.registryPath)).map(entry => ({ ...entry }))
    } catch {
      return null
    }
  }

  list(): PluginRegistryEntry[] {
    return this.read() ?? []
  }

  setStatus(pluginId: string, status: PluginRuntimeState): boolean {
    if (!isPluginId(pluginId) || !isRuntimeState(status)) return false
    try {
      const entries = readRegistry(this.registryPath)
      const current = entries[pluginId]
      if (!current) return false
      atomicWriteJson(this.registryPath, { plugins: { ...entries, [pluginId]: { ...current, status } } })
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
    try {
      existing = readRegistry(this.registryPath)[manifest.id]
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
    const trustedFingerprint = trustedKeyOf(existing)
    const signatureChange = developerMode
      ? 'developer-unverified'
      : signature.status === 'valid'
        ? !existing ? 'first-trust'
          : !trustedFingerprint ? existing.signatureStatus === 'valid' ? 'key-changed' : 'unsigned-to-signed'
            : trustedFingerprint === signature.fingerprint ? 'unchanged' : 'key-changed'
        : existing?.signatureStatus === 'valid' || trustedFingerprint ? 'signed-to-unsigned' : 'unchanged'
    const requiresSignatureConfirmation = signatureChange === 'key-changed' || signatureChange === 'signed-to-unsigned'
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
    const versionDirectory = path.join(pluginDirectory, manifest.version)
    const stagingDirectory = path.join(pluginDirectory, `.staging-${this.createToken()}`)
    const backupDirectory = path.join(pluginDirectory, `.backup-${this.createToken()}`)
    let backedUpExisting = false
    let stagedInstalled = false
    let entry: PluginRegistryEntry
    this.sweepLeftovers()
    try {
      ensureDirectory(this.pluginsDirectory)
      assertSafeExistingDirectory(this.pluginsDirectory)
      ensureDirectory(pluginDirectory)
      assertSafeExistingDirectory(pluginDirectory)
      const entries = readRegistry(this.registryPath)
      const existingTarget = fs.existsSync(versionDirectory)
      if (existingTarget) {
        const stat = fs.lstatSync(versionDirectory)
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw unsafePath('unsafe plugin version directory')
      }
      ensureDirectory(stagingDirectory)
      for (const [relativePath, bytes] of files) {
        const output = path.resolve(stagingDirectory, relativePath)
        if (!isPathInside(stagingDirectory, output)) throw unsafePath('unsafe plugin file path')
        ensureDirectory(path.dirname(output))
        fs.writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 })
      }
      if (existingTarget) {
        renameSyncWithRetry(versionDirectory, backupDirectory)
        backedUpExisting = true
      }
      renameSyncWithRetry(stagingDirectory, versionDirectory)
      stagedInstalled = true
      const previousEntry = entries[pluginId]
      const signatureFingerprint = prepared.publicPlan.developerMode
        ? undefined
        : prepared.publicPlan.signatureStatus === 'valid' ? prepared.publicPlan.signatureFingerprint : undefined
      const trustedKeyFingerprint = signatureFingerprint ?? trustedKeyOf(previousEntry)
      entry = {
        id: pluginId,
        currentVersion: manifest.version,
        status: 'installed',
        installedAt: now,
        grantedPermissions: { units: grantedPermissionUnits(manifest) },
        signatureStatus: prepared.publicPlan.developerMode ? 'unverified' : prepared.publicPlan.signatureStatus ?? 'unsigned',
        ...(signatureFingerprint ? { signatureFingerprint } : {}),
        ...(trustedKeyFingerprint ? { trustedKeyFingerprint } : {}),
      }
      entries[pluginId] = entry
      atomicWriteJson(this.registryPath, { plugins: entries })
    } catch (error) {
      try { fs.rmSync(stagingDirectory, { recursive: true, force: true }) } catch {}
      if (stagedInstalled) {
        try { fs.rmSync(versionDirectory, { recursive: true, force: true }) } catch {}
      }
      if (backedUpExisting) {
        try { renameSyncWithRetry(backupDirectory, versionDirectory) } catch {}
      }
      return { ok: false, error: isUnsafePathError(error) ? 'filesystem_unsafe' : 'install_failed' }
    }
    this.plans.delete(planToken)
    if (backedUpExisting) discardDirectory(backupDirectory)
    try {
      for (const name of fs.readdirSync(pluginDirectory)) {
        if (!PLUGIN_STORAGE_DIRECTORY_NAMES.includes(name) && name !== manifest.version && isSemverCore(name)) {
          discardDirectory(path.join(pluginDirectory, name))
        }
      }
    } catch {}
    return { ok: true, value: { ...entry }, ...(sourceFolder ? { sourceFolder } : {}) }
  }

  discardPlan(planToken: string): void {
    if (typeof planToken === 'string') this.plans.delete(planToken)
  }

  remove(pluginId: string, keepData: boolean): PluginRegistryResult<{ removed: true; keptData: boolean }> {
    if (!isPluginId(pluginId) || typeof keepData !== 'boolean') return { ok: false, error: 'plugin_not_found' }
    let entries: Record<string, PluginRegistryEntry>
    try {
      entries = readRegistry(this.registryPath)
    } catch {
      return { ok: false, error: 'registry_unavailable' }
    }
    if (!entries[pluginId]) return { ok: false, error: 'plugin_not_found' }
    const pluginDirectory = path.join(this.pluginsDirectory, pluginId)
    const removalDirectory = path.join(this.pluginsDirectory, `.${pluginId}.removing-${this.createToken()}`)
    let movedPluginDirectory = false
    try {
      assertSafeExistingDirectory(this.pluginsDirectory)
      assertSafeExistingDirectory(pluginDirectory)
      const existingDataNames = PLUGIN_STORAGE_DIRECTORY_NAMES.filter(name => fs.existsSync(path.join(pluginDirectory, name)))
      for (const name of existingDataNames) {
        const stat = fs.lstatSync(path.join(pluginDirectory, name))
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw unsafePath('unsafe plugin data directory')
      }
      const keptDataNames = keepData ? existingDataNames : []
      renameSyncWithRetry(pluginDirectory, removalDirectory)
      movedPluginDirectory = true
      if (keepData) {
        ensureDirectory(pluginDirectory)
        for (const name of keptDataNames) renameSyncWithRetry(path.join(removalDirectory, name), path.join(pluginDirectory, name))
      }
      const next = { ...entries }
      delete next[pluginId]
      atomicWriteJson(this.registryPath, { plugins: next })
    } catch (error) {
      try {
        if (movedPluginDirectory && fs.existsSync(removalDirectory)) {
          if (keepData) {
            for (const name of PLUGIN_STORAGE_DIRECTORY_NAMES) {
              if (fs.existsSync(path.join(pluginDirectory, name)) && !fs.existsSync(path.join(removalDirectory, name))) {
                renameSyncWithRetry(path.join(pluginDirectory, name), path.join(removalDirectory, name))
              }
            }
          }
          if (fs.existsSync(pluginDirectory)) fs.rmSync(pluginDirectory, { recursive: true, force: true })
          renameSyncWithRetry(removalDirectory, pluginDirectory)
        }
      } catch {}
      return { ok: false, error: isUnsafePathError(error) ? 'filesystem_unsafe' : 'install_failed' }
    }
    discardDirectory(removalDirectory)
    return { ok: true, value: { removed: true, keptData: keepData } }
  }

  // 只清自己前綴的目錄。`.backup-` 在目前版本目錄還在時才多餘；`.removing-` 在 registry 已無該插件時才代表移除已提交。
  private sweepLeftovers(): void {
    try {
      assertSafeExistingDirectory(this.pluginsDirectory)
      const entries = readRegistry(this.registryPath)
      for (const name of fs.readdirSync(this.pluginsDirectory)) {
        const removing = /^\.(.+)\.removing-/.exec(name)?.[1]
        if (removing !== undefined) {
          if (isPluginId(removing) && !entries[removing]) discardDirectory(path.join(this.pluginsDirectory, name))
          continue
        }
        const pluginDirectory = path.join(this.pluginsDirectory, name)
        if (!isPluginId(name) || !isRealDirectory(pluginDirectory)) continue
        const current = entries[name]?.currentVersion
        const backupIsSpare = current !== undefined && isRealDirectory(path.join(pluginDirectory, current))
        for (const child of fs.readdirSync(pluginDirectory)) {
          if (child.startsWith('.staging-') || (child.startsWith('.backup-') && backupIsSpare)) {
            discardDirectory(path.join(pluginDirectory, child))
          }
        }
      }
    } catch {}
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
