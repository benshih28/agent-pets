import * as fs from 'node:fs'
import * as path from 'node:path'
import { RecoverableJsonFile, type ParsedJson } from './storage/json-file.ts'
import { dndHasExpired, normalizeDndUntil } from './dnd-schedule.ts'
import type { DesktopPreferences, DesktopPreferencesPatch, LaunchAtStartupStatus } from '#shared/types/desktop.ts'
import { DEFAULT_LOCALE, isAppLocale } from '#shared/types/locale.ts'
import {
  CLAUDE_PERMISSION_WAIT_DEFAULT_SECONDS,
  CLAUDE_PERMISSION_WAIT_MAX_SECONDS,
  CLAUDE_PERMISSION_WAIT_MIN_SECONDS,
} from '#shared/types/permission.ts'
import { SOUND_DEFAULTS, SOUND_VOLUME } from '#shared/types/sound.ts'
import {
  UNSUPPORTED_DESKTOP_VISIBILITY_CAPABILITIES,
  type DesktopVisibilityCapabilities,
} from '#shared/types/desktop-visibility.ts'
import { isRecord } from '#shared/utils/value-guards.ts'

const PREFERENCES_MAX_BYTES = 64 * 1024

type StoredDesktopPreferences = Omit<DesktopPreferences, 'launchAtStartupSupported' | 'launchAtStartupStatus' | 'visibilityCapabilities'>

function supportedVisibilityPreference(
  enabled: boolean | undefined,
  supported: boolean,
): boolean {
  // A preference file can outlive the platform that wrote it; never project a stale `true` when the capability is unsupported.
  return supported && enabled === true
}

export interface LoginItemAdapter {
  supported: boolean
  /** Must not throw. */
  getStatus(): LaunchAtStartupStatus
  /** Must not throw. */
  setLaunchAtStartup(enabled: boolean): LaunchAtStartupStatus
}

export function resolveLoginItemExecutable(
  platform: NodeJS.Platform,
  isPackaged: boolean,
  execPath: string,
  portableExecutableFile?: string,
): string | null {
  if (!isPackaged) return null
  // Windows portable runs from a temporary extraction directory, so use PORTABLE_EXECUTABLE_FILE; the NSIS build has none and execPath is the real exe.
  const candidate = platform === 'win32' ? (portableExecutableFile ?? execPath) : execPath
  if (!candidate || !path.isAbsolute(candidate)) return null
  if (platform === 'win32' && path.extname(candidate).toLowerCase() !== '.exe') return null

  try {
    const stat = fs.lstatSync(candidate)
    return stat.isFile() && !stat.isSymbolicLink() ? candidate : null
  } catch {
    return null
  }
}

export function resolveLaunchIntent(status: LaunchAtStartupStatus, storedIntent: boolean): boolean {
  if (status === 'enabled') return true
  if (status === 'disabled' || status === 'unsupported') return false
  return storedIntent
}

export const DESKTOP_PREFERENCE_DEFAULTS: Readonly<StoredDesktopPreferences> = {
  dndEnabled: false,
  dndUntil: null,
  notificationsEnabled: true,
  permissionBubbleEnabled: true,
  claudePermissionRespondEnabled: false,
  claudePermissionWaitSeconds: CLAUDE_PERMISSION_WAIT_DEFAULT_SECONDS,
  presentationMcpEnabled: true,
  achievementsEnabled: true,
  edgeModeEnabled: false,
  shimejiEnabled: false,
  captureExclusionEnabled: false,
  fullscreenAutoHideEnabled: false,
  rightClickHideEnabled: false,
  completionMarkersEnabled: true,
  sessionJumpEnabled: true,
  sessionJumpSwitchAppEnabled: true,
  ...SOUND_DEFAULTS,
  launchAtStartup: false,
  locale: DEFAULT_LOCALE,
}

interface PreferenceRule<Value> {
  accepts(value: unknown): value is Value
  /** 接在鍵名之後的英文說明。 */
  expected: string
  normalize?(value: Value): Value
}

const booleanRule: PreferenceRule<boolean> = {
  accepts: value => typeof value === 'boolean',
  expected: 'must be boolean',
}

const inRange = (value: unknown, min: number, max: number): value is number => (
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
)

type PreferenceKey = keyof StoredDesktopPreferences
type BooleanKey = { [Key in PreferenceKey]: StoredDesktopPreferences[Key] extends boolean ? Key : never }[PreferenceKey]

const SPECIAL_RULES: { [Key in Exclude<PreferenceKey, BooleanKey>]: PreferenceRule<StoredDesktopPreferences[Key]> } = {
  locale: { accepts: isAppLocale, expected: 'is unsupported' },
  soundVolume: {
    accepts: value => inRange(value, SOUND_VOLUME.min, SOUND_VOLUME.max),
    expected: `must be a number from ${SOUND_VOLUME.min} to ${SOUND_VOLUME.max}`,
    normalize: Math.round,
  },
  claudePermissionWaitSeconds: {
    accepts: (value): value is number => Number.isInteger(value)
      && inRange(value, CLAUDE_PERMISSION_WAIT_MIN_SECONDS, CLAUDE_PERMISSION_WAIT_MAX_SECONDS),
    expected: `must be an integer from ${CLAUDE_PERMISSION_WAIT_MIN_SECONDS} to ${CLAUDE_PERMISSION_WAIT_MAX_SECONDS}`,
  },
  dndUntil: {
    accepts: (value): value is number | null => value === null || (typeof value === 'number' && Number.isFinite(value) && value > 0),
    expected: 'must be a positive number or null',
    normalize: value => (value === null ? null : Math.floor(value)),
  },
}

/** 每個可儲存的偏好恰好一條規則；鍵由預設值推導，沒列在 SPECIAL_RULES 的都是布林。 */
const RULES = Object.fromEntries(Object.keys(DESKTOP_PREFERENCE_DEFAULTS).map(key => (
  [key, Object.hasOwn(SPECIAL_RULES, key) ? SPECIAL_RULES[key as keyof typeof SPECIAL_RULES] : booleanRule]
))) as Record<PreferenceKey, PreferenceRule<unknown>>

function toStored(preferences: DesktopPreferences): StoredDesktopPreferences {
  return Object.fromEntries(Object.keys(RULES).map(key => [key, preferences[key as PreferenceKey]])) as unknown as StoredDesktopPreferences
}

function sanitizeStored(value: unknown): Partial<StoredDesktopPreferences> {
  if (!isRecord(value)) return {}
  return Object.fromEntries(Object.entries(RULES).flatMap(([key, rule]) => (
    rule.accepts(value[key]) ? [[key, rule.normalize ? rule.normalize(value[key]) : value[key]]] : []
  )))
}

function parseStored(value: unknown): ParsedJson<Partial<StoredDesktopPreferences>> | null {
  if (!isRecord(value)) return null
  const stored = sanitizeStored(value)
  return { value: stored, complete: Object.keys(RULES).every(key => !Object.hasOwn(value, key) || Object.hasOwn(stored, key)) }
}

export function parseDesktopPreferencesPatch(value: unknown): DesktopPreferencesPatch {
  if (!isRecord(value)) throw new TypeError('Desktop preferences patch must be an object')
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(RULES, key)) throw new TypeError(`Unsupported desktop preference: ${key}`)
    const rule = RULES[key as PreferenceKey]
    if (!rule.accepts(value[key])) throw new TypeError(`Desktop preference ${key} ${rule.expected}`)
  }
  return sanitizeStored(value)
}

export class DesktopPreferencesStore {
  private readonly file: RecoverableJsonFile<Partial<StoredDesktopPreferences>>
  private readonly loginItem: LoginItemAdapter
  private visibilityCapabilities: DesktopVisibilityCapabilities
  /** 寫入失敗的變更在這次執行中仍然有效。 */
  private unsaved: Partial<StoredDesktopPreferences> | null = null

  constructor(
    filePath: string,
    loginItem: LoginItemAdapter,
    visibilityCapabilities: DesktopVisibilityCapabilities = UNSUPPORTED_DESKTOP_VISIBILITY_CAPABILITIES,
  ) {
    this.file = new RecoverableJsonFile(filePath, {
      maxBytes: PREFERENCES_MAX_BYTES,
      parse: parseStored,
      empty: () => ({}),
      irregular: 'set-aside',
      unsafeError: () => new Error('Desktop preferences could not be read, so they were not overwritten'),
    })
    this.loginItem = loginItem
    this.visibilityCapabilities = visibilityCapabilities
  }

  setVisibilityCapabilities(
    visibilityCapabilities: DesktopVisibilityCapabilities,
  ): DesktopPreferences {
    this.visibilityCapabilities = visibilityCapabilities
    const stored = this.load()
    const captureExclusionEnabled = supportedVisibilityPreference(
      stored.captureExclusionEnabled,
      visibilityCapabilities.captureExclusion.supported,
    )
    const fullscreenAutoHideEnabled = supportedVisibilityPreference(
      stored.fullscreenAutoHideEnabled,
      visibilityCapabilities.fullscreenAutoHide.supported,
    )
    if (!this.file.unsafe && (stored.captureExclusionEnabled !== captureExclusionEnabled
      || stored.fullscreenAutoHideEnabled !== fullscreenAutoHideEnabled)) {
      this.persist(this.project({ ...stored, captureExclusionEnabled, fullscreenAutoHideEnabled }))
    }
    return this.get()
  }

  private load(): Partial<StoredDesktopPreferences> {
    return this.unsaved ?? this.file.get()
  }

  private currentLaunchAtStartup(stored: Partial<StoredDesktopPreferences>): {
    launchAtStartup: boolean
    launchAtStartupStatus: LaunchAtStartupStatus
  } {
    if (!this.loginItem.supported) return { launchAtStartup: false, launchAtStartupStatus: 'unsupported' }
    let status: LaunchAtStartupStatus
    try { status = this.loginItem.getStatus() } catch { status = 'error' }
    return { launchAtStartup: resolveLaunchIntent(status, stored.launchAtStartup ?? false), launchAtStartupStatus: status }
  }

  get(): DesktopPreferences {
    return this.project(this.load())
  }

  private project(stored: Partial<StoredDesktopPreferences>): DesktopPreferences {
    const now = Date.now()
    const dndExpired = dndHasExpired(stored.dndEnabled ?? false, stored.dndUntil, now)
    return {
      ...DESKTOP_PREFERENCE_DEFAULTS,
      ...stored,
      dndEnabled: dndExpired ? false : (stored.dndEnabled ?? false),
      dndUntil: dndExpired ? null : (stored.dndEnabled ? (stored.dndUntil ?? null) : null),
      captureExclusionEnabled: supportedVisibilityPreference(
        stored.captureExclusionEnabled,
        this.visibilityCapabilities.captureExclusion.supported,
      ),
      fullscreenAutoHideEnabled: supportedVisibilityPreference(
        stored.fullscreenAutoHideEnabled,
        this.visibilityCapabilities.fullscreenAutoHide.supported,
      ),
      ...this.currentLaunchAtStartup(stored),
      launchAtStartupSupported: this.loginItem.supported,
      visibilityCapabilities: this.visibilityCapabilities,
    }
  }

  initializeLegacySound(legacySoundEnabled: boolean): DesktopPreferences {
    const stored = this.load()
    if (!this.file.unsafe && typeof stored.soundEnabled !== 'boolean') {
      this.persist(this.project({ ...stored, soundEnabled: legacySoundEnabled }))
    }
    return this.get()
  }

  update(value: unknown): DesktopPreferences {
    const patch = parseDesktopPreferencesPatch(value)
    const current = this.get()
    const next: DesktopPreferences = { ...current, ...patch }
    const now = Date.now()
    // null 代表「直到手動關閉」，所以已過期的結束時間是關閉勿擾，不能正規化成 null。
    if (dndHasExpired(next.dndEnabled, next.dndUntil, now)) next.dndEnabled = false
    // The DND end time is clamped to a bounded window so a forged value cannot pin DND on indefinitely.
    next.dndUntil = normalizeDndUntil(next.dndUntil, next.dndEnabled, now)

    // Unsupported capabilities stay disabled even if an old settings file or a forged renderer request enables them.
    next.captureExclusionEnabled = supportedVisibilityPreference(
      next.captureExclusionEnabled,
      this.visibilityCapabilities.captureExclusion.supported,
    )
    next.fullscreenAutoHideEnabled = supportedVisibilityPreference(
      next.fullscreenAutoHideEnabled,
      this.visibilityCapabilities.fullscreenAutoHide.supported,
    )

    if (typeof patch.launchAtStartup === 'boolean') {
      if (this.loginItem.supported) {
        let status: LaunchAtStartupStatus
        try { status = this.loginItem.setLaunchAtStartup(patch.launchAtStartup) } catch { status = 'error' }
        next.launchAtStartupStatus = status
        // Keep the user's intent when the OS needs approval or refuses, so the toggle does not snap back.
        next.launchAtStartup = patch.launchAtStartup ? resolveLaunchIntent(status, true) : false
      } else {
        next.launchAtStartup = false
        next.launchAtStartupStatus = 'unsupported'
      }
    }

    this.persist(next)
    return next
  }

  private persist(preferences: DesktopPreferences): void {
    const stored = toStored(preferences)
    if (!this.file.unsafe) this.unsaved = stored
    this.file.write(stored)
    this.unsaved = null
  }
}
