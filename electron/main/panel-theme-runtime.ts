import { createHmac, randomBytes } from 'node:crypto'
import {
  buildPanelThemeState,
  checkPanelThemePackagedImage,
  checkPanelThemeUserImage,
  emptyPanelThemeState,
  isWoff2,
  PANEL_THEME_FONT_MAX_BYTES,
  PANEL_THEME_IMAGE_MAX_BYTES,
  PANEL_THEME_USER_IMAGE_MAX_BYTES,
  type PanelThemeSourcePlugin,
  type ResolvedPanelTheme,
} from '#shared/panel-theme/panel-themes.ts'
import { PanelThemeStore, PANEL_THEME_USER_IMAGE_FILE } from '../panel-theme-store.ts'
import {
  deleteUserImage, panelThemePluginImageDirectory, removePluginImages, storeUserImage, sweepOrphanUserImages,
  type UserImagePrepared,
} from '../panel-theme-images.ts'
import { pluginPanelErrorCode } from '../plugin-panel-validation.ts'
import type { PluginLocalizedText, PluginManifest } from '#shared/types/plugin.ts'
import {
  PET_THEME_COLOR_PROPERTIES,
  type PanelThemeMode, type PanelThemeRef, type PanelThemeState, type PanelThemeStoredUserImage, type PanelThemeUserImageOptions,
  type PetThemeModeState, type PetThemeState,
} from '#shared/types/panel-theme.ts'
import type { IpcErrorCode } from '#shared/types/ipc.ts'
import type { PluginThemeSnapshot } from '#shared/types/plugin-theme.ts'
import { buildPluginThemeSnapshot } from '../plugin-theme-tokens.ts'
import { ContentHashCache, PanelThemeResolveCache } from './panel-theme-cache.ts'
import { UserPanelThemeStore } from '../panel-theme-user-store.ts'
import { parseUserPanelThemeDefinition, userPanelThemeContribution } from '#shared/panel-theme/user-theme.ts'
import { userPanelThemeSchemaFailure, validateUserPanelTheme } from '#shared/panel-theme/diagnostics.ts'
import { USER_PANEL_THEME_MAX_COUNT, USER_PANEL_THEME_OWNER, USER_PANEL_THEME_SOURCE_NAME, type PanelThemeValidation, type UserPanelThemeRecord } from '#shared/types/panel-theme-user.ts'

type AssetKind = 'image' | 'font' | 'user'

interface TokenAsset {
  kind: AssetKind
  root: string
  relativePath: string
  maxBytes: number
}

export interface PanelThemeRegistryEntry {
  id: string
  /** 每次安裝都不同。 */
  revision: string
  /** 這次安裝的程式目錄。 */
  root: string
  status: string
}

export interface PanelThemeRuntimeContext {
  manifest: Pick<PluginManifest, 'name' | 'contributes'>
  enabled: boolean
  pluginsEnabled: boolean
}

export interface PanelThemeSyncInput {
  registry: readonly PanelThemeRegistryEntry[]
  contexts: ReadonlyMap<string, PanelThemeRuntimeContext>
  pluginsEnabled: boolean
}

export interface PanelThemeRuntimeOptions {
  userDataDirectory: string
  readRegularFileWithin(root: string, relativePath: string, maxBytes: number): Promise<Uint8Array | null>
  send(state: PanelThemeState): void
  sendPetStatus(state: PetThemeState): void
  /** 允許跨來源讀取字型的來源（受信任的面板渲染端）。 */
  rendererOrigin(): string | null
  sendPluginTheme(snapshot: PluginThemeSnapshot): void
  initialMode?: PanelThemeMode
  schedulePluginTheme?: (callback: () => void) => void
  salt?: Uint8Array
  resolveCache?: PanelThemeResolveCache
  now?: () => number
}

/** 「我的主題」；每個寫入都會重新解析並發布。 */
export interface UserPanelThemes {
  list(): UserPanelThemeRecord[]
  get(id: string): UserPanelThemeRecord | null
  create(name: unknown, definition: unknown): UserPanelThemeRecord
  update(id: unknown, definition: unknown, name?: unknown): UserPanelThemeRecord
  rename(id: unknown, name: unknown): UserPanelThemeRecord
  duplicate(id: unknown, name: unknown): UserPanelThemeRecord
  delete(id: unknown): boolean
}

export interface PanelAppearance {
  mode: PanelThemeMode
  forcedColors: boolean
}

export const PLUGIN_THEME_CHANGE_DELAY_MS = 100

const TOKEN_PATH = /^\/([0-9a-f]{32})$/

function hmacHex(salt: Uint8Array, value: string): string {
  return createHmac('sha256', salt).update(value, 'utf8').digest('hex')
}

export class PanelThemeRuntime {
  private readonly store: PanelThemeStore
  private readonly userThemes: UserPanelThemeStore
  readonly users: UserPanelThemes
  private readonly options: PanelThemeRuntimeOptions
  private readonly salt: Uint8Array
  private readonly resolvedCache: PanelThemeResolveCache
  private lastKeyByRevision = new Map<string, string>()
  private sources: PanelThemeSourcePlugin[] = []
  private pluginSources: PanelThemeSourcePlugin[] = []
  private readonly userResolveCache = new PanelThemeResolveCache({ maxEntries: USER_PANEL_THEME_MAX_COUNT })
  private readonly validationCache = new ContentHashCache<PanelThemeValidation>(validateUserPanelTheme)
  private tokens = new Map<string, TokenAsset>()
  private state: PanelThemeState = emptyPanelThemeState()
  private stateHash = ''
  private petStatus: PetThemeState = { light: null, dark: null }
  private petStatusHash = JSON.stringify({ light: null, dark: null })
  private roots = new Map<string, string>()
  private installed = new Set<string>([USER_PANEL_THEME_OWNER])
  private knownManifests = new Set<string>()
  private appearance: PanelAppearance
  private pluginTheme: PluginThemeSnapshot
  private pluginThemeSentHash: string
  private pluginThemeScheduled = false
  private readonly schedulePluginTheme: (callback: () => void) => void

  constructor(options: PanelThemeRuntimeOptions) {
    this.options = options
    this.salt = options.salt ?? randomBytes(32)
    this.resolvedCache = options.resolveCache ?? new PanelThemeResolveCache()
    this.store = new PanelThemeStore(options.userDataDirectory)
    this.userThemes = new UserPanelThemeStore(options.userDataDirectory, { validate: definition => this.validate(definition) })
    this.users = this.publishingUserThemes()
    this.appearance = { mode: options.initialMode ?? 'light', forcedColors: false }
    this.pluginTheme = buildPluginThemeSnapshot(null, this.appearance.mode)
    this.pluginThemeSentHash = JSON.stringify(this.pluginTheme)
    this.schedulePluginTheme = options.schedulePluginTheme
      ?? (callback => { setTimeout(callback, PLUGIN_THEME_CHANGE_DELAY_MS) })
  }

  getPluginTheme(): PluginThemeSnapshot {
    return this.pluginTheme
  }

  getPanelAppearance(): PanelAppearance {
    return { ...this.appearance }
  }

  setPanelAppearance(next: PanelAppearance): void {
    if (next.mode === this.appearance.mode && next.forcedColors === this.appearance.forcedColors) return
    this.appearance = { mode: next.mode, forcedColors: next.forcedColors }
    this.refreshPluginTheme()
  }

  getState(): PanelThemeState {
    return this.state
  }

  getPetStatus(): PetThemeState {
    return this.petStatus
  }

  getSources(): readonly PanelThemeSourcePlugin[] {
    return this.sources
  }

  // 先做有界的結構解析（封閉鍵集合、固定深度）：失敗不碰快取，只有解析後的標準定義才雜湊，所以任意深的巢狀 payload 不會進到遞迴序列化。
  validate(definition: unknown): PanelThemeValidation {
    const parsed = parseUserPanelThemeDefinition(definition)
    if (!parsed.ok) return userPanelThemeSchemaFailure(parsed)
    return this.validationCache.lookup(parsed.value).result
  }

  availableMode(ref: PanelThemeRef, mode: PanelThemeMode) {
    const source = this.sources.find(candidate => candidate.pluginId === ref.pluginId)
    if (!source?.available) return null
    return source.themes.find(theme => theme.id === ref.themeId)?.modes[mode] ?? null
  }

  setSlot(mode: PanelThemeMode, ref: PanelThemeRef | null): void {
    this.store.setSlot(mode, ref)
    this.publish()
  }

  /** 存檔、記錄並清掉不再被引用的舊圖；回傳失敗原因，成功是 null。 */
  setUserImage(ref: PanelThemeRef, mode: PanelThemeMode, prepared: Extract<UserImagePrepared, { ok: true }>): IpcErrorCode | null {
    const allowed = this.availableMode(ref, mode)?.userImage
    if (!allowed) return 'theme_unavailable'
    const previous = this.store.getUserImage(ref, mode)
    const entry: PanelThemeStoredUserImage = {
      file: prepared.file,
      type: prepared.type,
      width: prepared.width,
      height: prepared.height,
      bytes: prepared.bytes.byteLength,
      fit: previous?.fit ?? allowed.fit,
      position: previous?.position ?? 'center',
      dim: previous && previous.dim >= allowed.minDim ? previous.dim : allowed.defaultDim,
      blur: previous?.blur ?? 0,
      importedAt: new Date((this.options.now ?? Date.now)()).toISOString(),
    }
    try {
      storeUserImage(this.options.userDataDirectory, ref.pluginId, prepared)
    } catch {
      return 'write_failed'
    }
    let replaced: string | null
    try {
      replaced = this.store.setUserImage(ref, mode, entry)
    } catch (error) {
      this.releaseImage(ref.pluginId, prepared.file)
      return error instanceof RangeError ? 'write_failed' : pluginPanelErrorCode(error)
    }
    if (replaced) this.releaseImage(ref.pluginId, replaced)
    this.publish()
    return null
  }

  clearUserImage(ref: PanelThemeRef, mode: PanelThemeMode): void {
    const file = this.store.clearUserImage(ref, mode)
    if (file) this.releaseImage(ref.pluginId, file)
    this.publish()
  }

  /** 沒有圖片可套用時回傳 false。 */
  setUserImageOptions(ref: PanelThemeRef, mode: PanelThemeMode, options: PanelThemeUserImageOptions): boolean {
    if (!this.store.updateUserImageOptions(ref, mode, options)) return false
    this.publish()
    return true
  }

  // 同一張圖（以內容雜湊命名）可能被多個插槽共用，最後一個引用消失才刪檔。
  private releaseImage(pluginId: string, file: string): void {
    if (this.store.referencedFiles().has(`${pluginId}/${file}`)) return
    deleteUserImage(this.options.userDataDirectory, pluginId, file)
  }

  private publishingUserThemes(): UserPanelThemes {
    const changed = <T>(value: T): T => {
      this.refreshUserThemes()
      return value
    }
    return {
      list: () => this.userThemes.list(),
      get: id => this.userThemes.get(id),
      create: (name, definition) => changed(this.userThemes.create(name, definition)),
      update: (id, definition, name) => changed(this.userThemes.update(id, definition, name)),
      rename: (id, name) => changed(this.userThemes.rename(id, name)),
      duplicate: (id, name) => changed(this.userThemes.duplicate(id, name)),
      // 重新解析時的修剪會清掉指向它的插槽與背景圖。
      delete: id => this.userThemes.delete(id) && changed(true),
    }
  }

  private refreshUserThemes(): void {
    this.sources = [...this.pluginSources, this.userSource()]
    this.prune()
    this.publish()
  }

  private userSource(): PanelThemeSourcePlugin {
    const themes: ResolvedPanelTheme[] = []
    const live = new Set<string>()
    for (const record of this.userThemes.list()) {
      const { key, themes: resolved } = this.userResolveCache.get([userPanelThemeContribution(record.id, record.name, record.definition)])
      live.add(key)
      if (resolved?.[0]) themes.push(resolved[0])
    }
    this.userResolveCache.retain(live)
    return { pluginId: USER_PANEL_THEME_OWNER, revision: '1', pluginName: { ...USER_PANEL_THEME_SOURCE_NAME }, available: true, themes }
  }

  sync(input: PanelThemeSyncInput): void {
    const sources: PanelThemeSourcePlugin[] = []
    const liveKeys = new Set<string>()
    const keyByRevision = new Map<string, string>()
    this.installed = new Set(input.registry.map(entry => entry.id))
    this.roots = new Map(input.registry.map(entry => [entry.id, entry.root]))
    this.knownManifests = new Set()
    for (const entry of input.registry) {
      const context = input.contexts.get(entry.id)
      const revisionKey = `${entry.id}@${entry.revision}`
      let themes: ResolvedPanelTheme[] | null | undefined
      let key: string | undefined
      if (context) {
        this.knownManifests.add(entry.id)
        const declared = context.manifest.contributes.panelThemes
        if (declared?.length) ({ key, themes } = this.resolvedCache.get(declared))
      } else {
        key = this.lastKeyByRevision.get(revisionKey)
        themes = key === undefined ? undefined : this.resolvedCache.peek(key)
      }
      if (key !== undefined) {
        liveKeys.add(key)
        keyByRevision.set(revisionKey, key)
      }
      if (!themes?.length) continue
      const statusOk = entry.status === 'installed' || entry.status === 'enabled'
      const available = Boolean(context && statusOk && context.enabled && context.pluginsEnabled && input.pluginsEnabled)
      sources.push({
        pluginId: entry.id,
        revision: entry.revision,
        pluginName: context ? { ...context.manifest.name } : fallbackName(entry.id),
        available,
        ...(available ? {} : { unavailableReason: input.pluginsEnabled ? 'plugin_disabled' as const : 'plugins_off' as const }),
        themes,
      })
    }
    this.resolvedCache.retain(liveKeys)
    this.lastKeyByRevision = keyByRevision
    this.pluginSources = sources
    this.installed.add(USER_PANEL_THEME_OWNER)
    this.refreshUserThemes()
  }

  private publish(): void {
    const tokens = new Map<string, TokenAsset>()
    const imagesRoot = this.options.userDataDirectory
    const record = (token: string, asset: TokenAsset) => {
      tokens.set(token, asset)
      return `agent-pets://panel-theme/${token}`
    }
    const state = buildPanelThemeState(this.sources, this.store.get(), {
      packagedUrl: (kind, pluginId, revision, relativePath) => {
        const token = hmacHex(this.salt, `${kind}\u0000${pluginId}\u0000${revision}\u0000${relativePath}`).slice(0, 32)
        return record(token, {
          kind,
          root: this.roots.get(pluginId) ?? '',
          relativePath,
          maxBytes: kind === 'font' ? PANEL_THEME_FONT_MAX_BYTES : PANEL_THEME_IMAGE_MAX_BYTES,
        })
      },
      fontAlias: (pluginId, revision, themeId, fontId) => (
        `apt-${hmacHex(this.salt, `${pluginId}\u0000${revision}\u0000${themeId}\u0000${fontId}`).slice(0, 16)}`
      ),
      userImageUrl: (pluginId, file) => {
        const directory = panelThemePluginImageDirectory(imagesRoot, pluginId)
        if (!directory || !PANEL_THEME_USER_IMAGE_FILE.test(file)) return null
        const token = hmacHex(this.salt, `user\u0000${file.slice(0, 64)}`).slice(0, 32)
        return record(token, { kind: 'user', root: directory, relativePath: file, maxBytes: PANEL_THEME_USER_IMAGE_MAX_BYTES })
      },
    })
    this.tokens = tokens
    this.state = state
    this.publishPetStatus(state)
    this.refreshPluginTheme()
    const hash = JSON.stringify(state)
    if (hash === this.stateHash) return
    this.stateHash = hash
    this.options.send(state)
  }

  private publishPetStatus(state: PanelThemeState): void {
    const forMode = (mode: PanelThemeMode): PetThemeModeState | null => {
      const slot = state.slots[mode]
      if (slot.status !== 'active' || !slot.ref) return null
      const entry = state.themes.find(theme => theme.ref.pluginId === slot.ref!.pluginId && theme.ref.themeId === slot.ref!.themeId)
      const modeState = entry?.modes[mode]
      if (!modeState) return null
      const colors = Object.fromEntries(PET_THEME_COLOR_PROPERTIES.map(name => [name, modeState.properties[name]])) as PetThemeModeState['colors']
      return { colors, status: modeState.petStatus ? { ...modeState.petStatus } : null }
    }
    const next: PetThemeState = { light: forMode('light'), dark: forMode('dark') }
    const hash = JSON.stringify(next)
    this.petStatus = next
    if (hash === this.petStatusHash) return
    this.petStatusHash = hash
    this.options.sendPetStatus(next)
  }

  private refreshPluginTheme(): void {
    const { mode, forcedColors } = this.appearance
    const slot = this.state.slots[mode]
    const theme = slot.status === 'active' && slot.ref && !forcedColors
      ? this.sources.find(source => source.pluginId === slot.ref!.pluginId)?.themes.find(candidate => candidate.id === slot.ref!.themeId) ?? null
      : null
    this.pluginTheme = buildPluginThemeSnapshot(theme, mode)
    if (this.pluginThemeScheduled) return
    this.pluginThemeScheduled = true
    this.schedulePluginTheme(() => {
      this.pluginThemeScheduled = false
      // 去重放在送出時：A→B→A 在合併期間內來回切換不會送出重複快照。
      const hash = JSON.stringify(this.pluginTheme)
      if (hash === this.pluginThemeSentHash) return
      this.pluginThemeSentHash = hash
      try { this.options.sendPluginTheme(this.pluginTheme) } catch {}
    })
  }

  removePlugin(pluginId: string): void {
    let changed = false
    try { changed = this.store.removePlugin(pluginId) } catch {}
    removePluginImages(this.options.userDataDirectory, pluginId)
    if (changed) this.publish()
  }

  sweep(): number {
    if (this.store.mayMissReferences()) return 0
    return sweepOrphanUserImages(this.options.userDataDirectory, this.store.referencedFiles())
  }

  private prune(): void {
    let removed: string[] = []
    try {
      removed = this.store.prune({
        isInstalled: pluginId => this.installed.has(pluginId),
        modeExists: (pluginId, themeId, mode) => this.modeKnown(pluginId, themeId, mode, false),
        allowsUserImage: (pluginId, themeId, mode) => this.modeKnown(pluginId, themeId, mode, true),
      })
    } catch {
      return
    }
    for (const entry of removed) {
      const separator = entry.indexOf('/')
      this.releaseImage(entry.slice(0, separator), entry.slice(separator + 1))
    }
  }

  // 未知的 manifest（例如因當機而被停用的插件）絕不修剪；「我的主題」以磁碟上的記錄為準，只有明確刪除才會清掉。
  private modeKnown(pluginId: string, themeId: string, mode: PanelThemeMode, needsUserImage: boolean): boolean {
    if (pluginId === USER_PANEL_THEME_OWNER) return this.userThemes.retains(themeId, mode, needsUserImage)
    if (!this.knownManifests.has(pluginId)) return true
    const theme = this.sources.find(source => source.pluginId === pluginId)?.themes.find(candidate => candidate.id === themeId)
    const resolved = theme?.modes[mode]
    return Boolean(resolved && (!needsUserImage || resolved.userImage))
  }

  // 只接受 token 與 GET，並對送出的位元組重新檢查檔頭。
  async handleRequest(rawUrl: string, method: string): Promise<Response> {
    if (method !== 'GET') return new Response('Method not allowed', { status: 405 })
    let url: URL
    try { url = new URL(rawUrl) } catch { return notFound() }
    if (url.protocol !== 'agent-pets:' || url.hostname !== 'panel-theme' || url.search || url.hash
      || url.username || url.password || url.port) return notFound()
    const match = TOKEN_PATH.exec(url.pathname)
    const asset = match ? this.tokens.get(match[1]!) : undefined
    if (!asset) return notFound()
    const data = await this.options.readRegularFileWithin(asset.root, asset.relativePath, asset.maxBytes)
    if (!data) return notFound()
    let contentType: string
    if (asset.kind === 'font') {
      if (!isWoff2(data) || data.byteLength > PANEL_THEME_FONT_MAX_BYTES) return notFound()
      contentType = 'font/woff2'
    } else {
      const check = asset.kind === 'user' ? checkPanelThemeUserImage(data) : checkPanelThemePackagedImage(data)
      if (!check.ok) return notFound()
      contentType = check.type
    }
    const headers: Record<string, string> = {
      'content-type': contentType,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=31536000, immutable',
    }
    // 字型一定是 CORS 請求；使用者圖片要讓主題編輯器在 canvas 上取色（crossOrigin 載入）。
    // 只回給受信任的面板來源，插件分區根本沒有這個 host。
    const origin = asset.kind === 'image' ? null : this.options.rendererOrigin()
    if (origin) {
      headers['access-control-allow-origin'] = origin
      headers.vary = 'Origin'
    }
    return new Response(new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength), { status: 200, headers })
  }
}

function notFound(): Response {
  return new Response('Not found', { status: 404 })
}

function fallbackName(pluginId: string): PluginLocalizedText {
  return { 'zh-TW': pluginId, 'en-US': pluginId }
}
