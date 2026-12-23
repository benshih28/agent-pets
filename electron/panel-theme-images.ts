import { assertRealDirectory, ensurePrivateDirectory } from './storage/directory.ts'
import { readRegularBytes } from './storage/regular-bytes.ts'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { writeFileAtomicSync } from './storage/atomic-file-write.ts'
import { checkPanelThemeUserImage, PANEL_THEME_USER_IMAGE_MAX_BYTES, type PanelThemeImageKind } from '#shared/panel-theme/panel-themes.ts'
import { PANEL_THEME_USER_IMAGE_FILE } from './panel-theme-store.ts'
import { isPanelThemeOwnerId } from '#shared/types/panel-theme-user.ts'
import { isErrorCode } from './storage/json-file.ts'

export const PANEL_THEME_IMAGES_DIRECTORY = 'panel-theme-images'
export const PANEL_THEME_SWEEP_LIMIT = 256

const EXTENSION: Record<PanelThemeImageKind, 'png' | 'jpg' | 'webp'> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
}

export type UserImageReadError = 'image_invalid' | 'image_too_large'

export type UserImagePrepared =
  | { ok: true; bytes: Uint8Array; type: PanelThemeImageKind; width: number; height: number; sha256: string; file: string }
  | { ok: false; error: 'image_invalid' | 'image_too_large'; reason?: 'animated' }

export async function readUserImageSource(filePath: string): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: UserImageReadError }> {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return { ok: false, error: 'image_invalid' }
  try {
    const read = await readRegularBytes(filePath, PANEL_THEME_USER_IMAGE_MAX_BYTES)
    if (read.status === 'ok') return { ok: true, bytes: read.bytes }
    return { ok: false, error: read.status === 'too_large' ? 'image_too_large' : 'image_invalid' }
  } catch {
    return { ok: false, error: 'image_invalid' }
  }
}

// 只看檔頭、絕不解碼。
export function prepareUserImage(bytes: Uint8Array): UserImagePrepared {
  const check = checkPanelThemeUserImage(bytes)
  if (!check.ok) {
    return check.error === 'image_animated'
      ? { ok: false, error: 'image_invalid', reason: 'animated' }
      : { ok: false, error: check.error }
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { ok: true, bytes, type: check.type, width: check.width, height: check.height, sha256, file: `${sha256}.${EXTENSION[check.type]}` }
}

const unsafeImageDirectory = () => new TypeError('unsafe panel theme image directory')

export function panelThemeImagesRoot(userDataDirectory: string): string {
  return path.join(userDataDirectory, PANEL_THEME_IMAGES_DIRECTORY)
}

export function panelThemePluginImageDirectory(userDataDirectory: string, pluginId: string): string | null {
  return isPanelThemeOwnerId(pluginId) ? path.join(panelThemeImagesRoot(userDataDirectory), pluginId) : null
}

export function storeUserImage(userDataDirectory: string, pluginId: string, prepared: Extract<UserImagePrepared, { ok: true }>): void {
  const directory = panelThemePluginImageDirectory(userDataDirectory, pluginId)
  if (!directory || !PANEL_THEME_USER_IMAGE_FILE.test(prepared.file)) throw new TypeError('invalid panel theme image target')
  assertRealDirectory(userDataDirectory, unsafeImageDirectory)
  ensurePrivateDirectory(panelThemeImagesRoot(userDataDirectory), unsafeImageDirectory)
  ensurePrivateDirectory(directory, unsafeImageDirectory)
  const target = path.join(directory, prepared.file)
  try {
    const existing = fs.lstatSync(target)
    if (existing.isFile() && !existing.isSymbolicLink() && existing.size === prepared.bytes.byteLength) return
    if (existing.isSymbolicLink() || !existing.isFile()) throw new TypeError('unsafe panel theme image file')
  } catch (error) {
    if (!isErrorCode(error, 'ENOENT')) throw error
  }
  const temporaryPath = path.join(directory, `.${prepared.sha256}.${randomUUID()}.tmp`)
  writeFileAtomicSync(target, prepared.bytes, { temporaryPath, mode: 0o600 })
}

export function deleteUserImage(userDataDirectory: string, pluginId: string, file: string): void {
  const directory = panelThemePluginImageDirectory(userDataDirectory, pluginId)
  if (!directory || !PANEL_THEME_USER_IMAGE_FILE.test(file)) return
  try {
    assertRealDirectory(directory, unsafeImageDirectory)
    const target = path.join(directory, file)
    const stat = fs.lstatSync(target)
    if (stat.isFile() || stat.isSymbolicLink()) fs.rmSync(target, { force: true })
  } catch {}
}

export function removePluginImages(userDataDirectory: string, pluginId: string): void {
  const directory = panelThemePluginImageDirectory(userDataDirectory, pluginId)
  if (!directory) return
  try {
    assertRealDirectory(panelThemeImagesRoot(userDataDirectory), unsafeImageDirectory)
    const stat = fs.lstatSync(directory)
    if (stat.isSymbolicLink()) {
      fs.rmSync(directory, { force: true })
      return
    }
    if (stat.isDirectory()) fs.rmSync(directory, { recursive: true, force: true })
  } catch {}
}

export function sweepOrphanUserImages(userDataDirectory: string, referenced: ReadonlySet<string>, limit = PANEL_THEME_SWEEP_LIMIT): number {
  const root = panelThemeImagesRoot(userDataDirectory)
  let examined = 0
  let removed = 0
  try {
    assertRealDirectory(root, unsafeImageDirectory)
  } catch {
    return 0
  }
  let plugins: fs.Dirent[]
  try { plugins = fs.readdirSync(root, { withFileTypes: true }) } catch { return 0 }
  for (const plugin of plugins) {
    if (examined >= limit) break
    examined += 1
    const pluginDirectory = path.join(root, plugin.name)
    if (!plugin.isDirectory() || plugin.isSymbolicLink() || !isPanelThemeOwnerId(plugin.name)) {
      try { fs.rmSync(pluginDirectory, { force: true, recursive: plugin.isDirectory() && !plugin.isSymbolicLink() }) } catch {}
      removed += 1
      continue
    }
    let files: fs.Dirent[]
    try { files = fs.readdirSync(pluginDirectory, { withFileTypes: true }) } catch { continue }
    for (const file of files) {
      if (examined >= limit) break
      examined += 1
      if (file.isFile() && PANEL_THEME_USER_IMAGE_FILE.test(file.name) && referenced.has(`${plugin.name}/${file.name}`)) continue
      try {
        fs.rmSync(path.join(pluginDirectory, file.name), { force: true, recursive: file.isDirectory() && !file.isSymbolicLink() })
        removed += 1
      } catch {}
    }
    try {
      if (fs.readdirSync(pluginDirectory).length === 0) fs.rmdirSync(pluginDirectory)
    } catch {}
  }
  return removed
}
