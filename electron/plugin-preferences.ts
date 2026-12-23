import * as path from 'node:path'
import type { PluginInstancePreferences, PluginPreferences, PluginResourceLimits } from '#shared/types/plugin.ts'
import { isValidPetId } from '#shared/utils/pet-id.ts'
import { isValidPluginNetworkHost } from './plugin-manifest.ts'
import { CodedError } from './coded-error.ts'
import { isPluginCatalogUrl } from './plugin-catalog.ts'
import { DEFAULT_PLUGIN_CATALOG_URL } from '#shared/types/plugin-catalog.ts'
import { isWithinBounds, PLUGIN_RATE_BOUNDS, PLUGIN_RESOURCE_BOUNDS } from '#shared/types/plugin-resources.ts'
import { RecoverableJsonFile, type ParsedJson } from './storage/json-file.ts'
import { isPluginId } from '#shared/types/id-patterns.ts'
import { isRecord } from '#shared/utils/value-guards.ts'

export const PLUGIN_PREFERENCES_FILENAME = 'plugin-preferences.json'
export const PLUGIN_PREFERENCES_MAX_BYTES = 1024 * 1024

export class PluginPreferencesFileError extends Error {
  readonly code = 'unsafe_file'

  constructor() {
    super('Plugin preferences file is unsafe')
    this.name = 'PluginPreferencesFileError'
  }
}

export function pluginHostMemoryBudgetMb(memoryMbPerPlugin: number, activePluginCount: number): number {
  if (!Number.isFinite(memoryMbPerPlugin) || memoryMbPerPlugin <= 0 || activePluginCount <= 0) return 0
  return memoryMbPerPlugin * activePluginCount
}

export const DEFAULT_PLUGIN_RESOURCES = Object.freeze(Object.fromEntries(
  Object.entries(PLUGIN_RESOURCE_BOUNDS).map(([key, bounds]) => [key, bounds.default]),
)) as Readonly<PluginResourceLimits>

export const DEFAULT_PLUGIN_PREFERENCES = Object.freeze({
  pluginsEnabled: false,
  developerMode: false,
  onlineCatalogEnabled: false,
  dailyUpdateCheck: false,
  catalogUrl: DEFAULT_PLUGIN_CATALOG_URL,
  resources: DEFAULT_PLUGIN_RESOURCES,
  plugins: Object.freeze({}),
}) as PluginPreferences

const RESOURCE_KEYS = Object.keys(PLUGIN_RESOURCE_BOUNDS) as (keyof PluginResourceLimits)[]
const PLUGIN_PREFERENCE_KEYS = new Set(['enabled', 'muted', 'rateLimitPer10Min', 'targetPetId', 'grantedHosts'])

function clonePluginPreferences(value: PluginPreferences): PluginPreferences {
  const plugins: Record<string, PluginInstancePreferences> = {}
  for (const [pluginId, preference] of Object.entries(value.plugins)) {
    plugins[pluginId] = { ...preference, grantedHosts: [...preference.grantedHosts] }
  }
  return {
    pluginsEnabled: value.pluginsEnabled,
    developerMode: value.developerMode,
    onlineCatalogEnabled: value.onlineCatalogEnabled,
    dailyUpdateCheck: value.dailyUpdateCheck,
    catalogUrl: value.catalogUrl,
    resources: { ...value.resources },
    plugins,
  }
}

function defaultPluginPreference(): PluginInstancePreferences {
  return {
    enabled: false,
    muted: false,
    rateLimitPer10Min: PLUGIN_RATE_BOUNDS.default,
    targetPetId: null,
    grantedHosts: [],
  }
}

// strict（IPC patch）遇到任何不合法就整份拒絕；否則（磁碟內容）只略過不合法的欄位。
function parseResourceValues(value: unknown, strict: boolean): PluginResourceLimits | null {
  if (!isRecord(value)) return null
  if (strict && Object.keys(value).some(key => !RESOURCE_KEYS.includes(key as keyof PluginResourceLimits))) return null
  const result: PluginResourceLimits = { ...DEFAULT_PLUGIN_RESOURCES }
  for (const key of RESOURCE_KEYS) {
    const raw = value[key]
    if (raw === undefined) continue
    if (isWithinBounds(raw, PLUGIN_RESOURCE_BOUNDS[key])) result[key] = raw
    else if (strict) return null
  }
  return result
}

function parseGrantedHosts(value: unknown): { hosts: string[] } | { error: 'list' | 'host' | 'duplicate' } {
  if (!Array.isArray(value) || value.length > 50) return { error: 'list' }
  const hosts = new Set<string>()
  for (const host of value) {
    if (!isValidPluginNetworkHost(host, false)) return { error: 'host' }
    const normalized = host.toLowerCase()
    if (hosts.has(normalized)) return { error: 'duplicate' }
    hosts.add(normalized)
  }
  return { hosts: [...hosts] }
}

/** `enabled` 看不懂時無法判斷使用者的意思，整筆當成沒啟用過；其他欄位不合法只重設該欄位。 */
function parseStoredPluginPreference(value: unknown): ParsedJson<PluginInstancePreferences> | null {
  if (!isRecord(value) || (value.enabled !== undefined && typeof value.enabled !== 'boolean')) return null
  const preference = defaultPluginPreference()
  let complete = true
  const { enabled, muted, rateLimitPer10Min, targetPetId, grantedHosts } = value
  if (enabled !== undefined) preference.enabled = enabled
  if (typeof muted === 'boolean') preference.muted = muted
  else if (muted !== undefined) complete = false
  if (isWithinBounds(rateLimitPer10Min, PLUGIN_RATE_BOUNDS)) preference.rateLimitPer10Min = rateLimitPer10Min
  else if (rateLimitPer10Min !== undefined) complete = false
  if (isValidPetId(targetPetId, 64)) preference.targetPetId = targetPetId
  else if (targetPetId !== undefined && targetPetId !== null) complete = false
  if (grantedHosts !== undefined) {
    const parsed = parseGrantedHosts(grantedHosts)
    if ('error' in parsed) complete = false
    else preference.grantedHosts = parsed.hosts
  }
  return { value: preference, complete }
}

function parseStoredPreferences(value: Record<string, unknown>): ParsedJson<PluginPreferences> {
  const pluginsEnabled = typeof value.pluginsEnabled === 'boolean' ? value.pluginsEnabled : false
  const developerMode = typeof value.developerMode === 'boolean' ? value.developerMode : false
  const onlineCatalogEnabled = value.onlineCatalogEnabled === true
  const dailyUpdateCheck = onlineCatalogEnabled && value.dailyUpdateCheck === true
  const catalogUrl = value.catalogUrl === undefined
    ? DEFAULT_PLUGIN_CATALOG_URL
    : typeof value.catalogUrl === 'string' && value.catalogUrl.length <= 2_048
      && (value.catalogUrl === '' || isPluginCatalogUrl(value.catalogUrl)) ? value.catalogUrl : DEFAULT_PLUGIN_CATALOG_URL
  const resources = parseResourceValues(value.resources, false) ?? { ...DEFAULT_PLUGIN_RESOURCES }

  const plugins: Record<string, PluginInstancePreferences> = {}
  let complete = value.plugins === undefined || isRecord(value.plugins)
  for (const [pluginId, rawPreference] of isRecord(value.plugins) ? Object.entries(value.plugins) : []) {
    const parsed = isPluginId(pluginId) ? parseStoredPluginPreference(rawPreference) : null
    if (parsed) plugins[pluginId] = parsed.value
    if (!parsed?.complete) complete = false
  }

  const preferences = { pluginsEnabled, developerMode, onlineCatalogEnabled, dailyUpdateCheck, catalogUrl, resources, plugins }
  // 欄位值與檔案不同就是被重設過；缺少的欄位與這版不認得的欄位不算。
  const kept = (raw: Record<string, unknown>, parsed: object) => Object.entries(parsed).every(([key, item]) => (
    raw[key] === undefined || typeof item === 'object' || raw[key] === item
  ))
  complete &&= kept(value, preferences) && (value.resources === undefined || (isRecord(value.resources) && kept(value.resources, resources)))
  return { value: preferences, complete }
}

function isIsoCalendarDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const timestamp = Date.parse(`${value}T00:00:00.000Z`)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value
}

function parseGlobalPatch(value: unknown): {
  pluginsEnabled?: boolean
  developerMode?: boolean
  onlineCatalogEnabled?: boolean
  dailyUpdateCheck?: boolean
  catalogUrl?: string
  resources?: Partial<PluginResourceLimits>
} {
  if (!isRecord(value)) throw new TypeError('Plugin preferences patch must be an object')
  const allowed = new Set(['pluginsEnabled', 'developerMode', 'onlineCatalogEnabled', 'dailyUpdateCheck', 'catalogUrl', 'resources'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`Unsupported plugin preference: ${key}`)
  }
  const patch: {
    pluginsEnabled?: boolean
    developerMode?: boolean
    onlineCatalogEnabled?: boolean
    dailyUpdateCheck?: boolean
    catalogUrl?: string
    resources?: Partial<PluginResourceLimits>
  } = {}
  for (const key of ['pluginsEnabled', 'developerMode', 'onlineCatalogEnabled', 'dailyUpdateCheck'] as const) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'boolean') throw new TypeError(`Plugin preference ${key} must be boolean`)
      patch[key] = value[key]
    }
  }
  if (value.catalogUrl !== undefined) {
    if (typeof value.catalogUrl !== 'string' || value.catalogUrl.length > 2_048
      || (value.catalogUrl !== '' && !isPluginCatalogUrl(value.catalogUrl))) {
      throw new CodedError('catalog_url_invalid', 'Plugin catalog URL is invalid')
    }
    patch.catalogUrl = value.catalogUrl
  }
  if (value.resources !== undefined) {
    const resources = parseResourceValues(value.resources, true)
    if (!resources) throw new TypeError('Plugin resource limits are invalid or exceed their hard bounds')
    const supplied = value.resources as Record<string, number>
    patch.resources = Object.fromEntries(Object.keys(supplied).map(key => [key, resources[key as keyof PluginResourceLimits]]))
  }
  return patch
}

const GRANTED_HOSTS_ERRORS = {
  list: 'Plugin granted hosts must contain at most 50 hosts',
  host: 'Plugin granted host is invalid',
  duplicate: 'Plugin granted hosts must be unique',
} as const

function parsePluginPatch(value: unknown): Partial<PluginInstancePreferences> {
  if (!isRecord(value)) throw new TypeError('Per-plugin preferences patch must be an object')
  for (const key of Object.keys(value)) {
    if (!PLUGIN_PREFERENCE_KEYS.has(key)) throw new TypeError(`Unsupported per-plugin preference: ${key}`)
  }
  const patch: Partial<PluginInstancePreferences> = {}
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== 'boolean') throw new TypeError('Plugin enabled preference must be boolean')
    patch.enabled = value.enabled
  }
  if (value.muted !== undefined) {
    if (typeof value.muted !== 'boolean') throw new TypeError('Plugin muted preference must be boolean')
    patch.muted = value.muted
  }
  if (value.rateLimitPer10Min !== undefined) {
    if (!isWithinBounds(value.rateLimitPer10Min, PLUGIN_RATE_BOUNDS)) {
      throw new TypeError(`Plugin notification rate must be an integer from ${PLUGIN_RATE_BOUNDS.min} to ${PLUGIN_RATE_BOUNDS.max}`)
    }
    patch.rateLimitPer10Min = value.rateLimitPer10Min
  }
  if (value.targetPetId !== undefined) {
    const targetPetId = value.targetPetId
    if (targetPetId !== null && !isValidPetId(targetPetId, 64)) {
      throw new TypeError('Plugin target pet id is invalid')
    }
    patch.targetPetId = targetPetId as string | null
  }
  if (value.grantedHosts !== undefined) {
    const parsed = parseGrantedHosts(value.grantedHosts)
    if ('error' in parsed) throw new TypeError(GRANTED_HOSTS_ERRORS[parsed.error])
    patch.grantedHosts = parsed.hosts
  }
  return patch
}

interface StoredPreferences {
  preferences: PluginPreferences
  lastCatalogAutoCheckDay: string | null
}

function parseStored(value: unknown): ParsedJson<StoredPreferences> | null {
  if (!isRecord(value)) return null
  const { value: preferences, complete } = parseStoredPreferences(value)
  const day = value.lastCatalogAutoCheckDay
  return { value: { preferences, lastCatalogAutoCheckDay: typeof day === 'string' && isIsoCalendarDay(day) ? day : null }, complete }
}

export class PluginPreferencesStore {
  private readonly file: RecoverableJsonFile<StoredPreferences>

  constructor(userDataDirectory: string) {
    if (!path.isAbsolute(userDataDirectory)) throw new TypeError('Plugin preferences require an absolute userData directory')
    this.file = new RecoverableJsonFile(path.join(userDataDirectory, PLUGIN_PREFERENCES_FILENAME), {
      maxBytes: PLUGIN_PREFERENCES_MAX_BYTES,
      parse: parseStored,
      empty: () => ({ preferences: clonePluginPreferences(DEFAULT_PLUGIN_PREFERENCES), lastCatalogAutoCheckDay: null }),
      serialize: ({ preferences, lastCatalogAutoCheckDay }) => ({ ...preferences, ...(lastCatalogAutoCheckDay ? { lastCatalogAutoCheckDay } : {}) }),
      irregular: 'refuse',
      unsafeError: () => new PluginPreferencesFileError(),
    })
  }

  get(): PluginPreferences {
    return clonePluginPreferences(this.load())
  }

  getLastCatalogAutoCheckDay(): string | null {
    return this.file.get().lastCatalogAutoCheckDay
  }

  setLastCatalogAutoCheckDay(day: string): void {
    if (!isIsoCalendarDay(day)) throw new TypeError('Catalog auto-check day is invalid')
    this.persist({ ...this.file.get(), lastCatalogAutoCheckDay: day })
  }

  getPlugin(pluginId: string): PluginInstancePreferences {
    if (!isPluginId(pluginId)) throw new TypeError('Plugin id is invalid')
    const preference = this.load().plugins[pluginId] ?? defaultPluginPreference()
    return { ...preference, grantedHosts: [...preference.grantedHosts] }
  }

  updateGlobal(value: unknown): PluginPreferences {
    const patch = parseGlobalPatch(value)
    const stored = this.file.get()
    const current = stored.preferences
    const next: PluginPreferences = {
      ...current,
      ...patch,
      dailyUpdateCheck: patch.dailyUpdateCheck
        ?? (patch.onlineCatalogEnabled === false ? false : current.dailyUpdateCheck),
      resources: patch.resources ? { ...current.resources, ...patch.resources } : { ...current.resources },
      plugins: current.plugins,
    }
    if (next.dailyUpdateCheck && !next.onlineCatalogEnabled) {
      throw new TypeError('Daily plugin update checks require the online catalog')
    }
    this.persist({ ...stored, preferences: next })
    return clonePluginPreferences(next)
  }

  /** `replaced` 是這次真的換掉的值：只有它能拿來還原，另外讀的可能是讀不到時的預設值。 */
  updatePlugin(pluginId: string, value: unknown): { preferences: PluginPreferences, replaced: PluginInstancePreferences } {
    if (!isPluginId(pluginId)) throw new TypeError('Plugin id is invalid')
    const patch = parsePluginPatch(value)
    const stored = this.file.get()
    const current = stored.preferences
    const existing = current.plugins[pluginId] ?? defaultPluginPreference()
    const next: PluginPreferences = {
      ...current,
      resources: { ...current.resources },
      plugins: {
        ...current.plugins,
        [pluginId]: {
          ...existing,
          ...patch,
          grantedHosts: patch.grantedHosts ? [...patch.grantedHosts] : [...existing.grantedHosts],
        },
      },
    }
    this.persist({ ...stored, preferences: next })
    return { preferences: clonePluginPreferences(next), replaced: { ...existing, grantedHosts: [...existing.grantedHosts] } }
  }

  removePlugin(pluginId: string): PluginPreferences {
    if (!isPluginId(pluginId)) throw new TypeError('Plugin id is invalid')
    const stored = this.file.get()
    const current = stored.preferences
    const plugins = { ...current.plugins }
    delete plugins[pluginId]
    const next: PluginPreferences = { ...current, resources: { ...current.resources }, plugins }
    this.persist({ ...stored, preferences: next })
    return clonePluginPreferences(next)
  }

  private load(): PluginPreferences {
    return this.file.get().preferences
  }

  /** `stored` 要從同一次 `file.get()` 改出來：中途再讀一次若成功，就會用第一次讀不到時的預設值蓋掉檔案。 */
  private persist(stored: StoredPreferences): void {
    this.file.write({ ...stored, preferences: clonePluginPreferences(stored.preferences) })
  }
}
