import { isDeepStrictEqual } from 'node:util'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import type { DesktopVisibilityCapabilities } from '#shared/types/desktop-visibility.ts'
import type { AppLocale } from '#shared/types/locale.ts'
import { DESKTOP_PREFERENCE_DEFAULTS, type DesktopPreferencesStore } from '../desktop-preferences.ts'

const MAX_TIMER_MS = 2_147_483_647
const DND_EXPIRY_SLACK_MS = 50

export interface PreferencesServiceDeps {
  openStore(capabilities: DesktopVisibilityCapabilities): DesktopPreferencesStore
  capabilities(): DesktopVisibilityCapabilities
  setLocale(locale: AppLocale): void
  /** 偏好變更後的所有副作用；順序有意義，集中在組裝點的同一個函式。 */
  onUpdated(previous: DesktopPreferences, next: DesktopPreferences): void
  onCapabilitiesChanged(next: DesktopPreferences): void
  /** 勿擾到期；回傳的動作在偏好更新之後執行。 */
  onDndExpired(): () => void
  now?: () => number
}

export interface PreferencesService {
  start(): void
  /** 儲存檔還沒開啟時回傳預設值。 */
  current(): DesktopPreferences
  update(patch: unknown): DesktopPreferences
  /** 只在第一次啟動時採用舊版 renderer 存的音效開關。 */
  adoptLegacySound(enabled: boolean): DesktopPreferences
  syncCapabilities(): DesktopPreferences | null
  scheduleDndExpiry(): void
  dispose(): void
}

function defaultPreferences(visibilityCapabilities: DesktopVisibilityCapabilities): DesktopPreferences {
  return { ...DESKTOP_PREFERENCE_DEFAULTS, launchAtStartupSupported: false, launchAtStartupStatus: 'unsupported', visibilityCapabilities }
}

function sameCapabilities(left: DesktopVisibilityCapabilities, right: DesktopVisibilityCapabilities): boolean {
  return (['captureExclusion', 'fullscreenAutoHide'] as const).every(key => (
    left[key].supported === right[key].supported && left[key].mode === right[key].mode
  ))
}

export function createPreferencesService(deps: PreferencesServiceDeps): PreferencesService {
  const now = deps.now ?? (() => Date.now())
  let store: DesktopPreferencesStore | null = null
  // 不能用 store.get() 當「變更前」：勿擾一到期它就回報已關閉，到期造成的變更會看不出來。
  let applied: DesktopPreferences | null = null
  let dndTimer: ReturnType<typeof setTimeout> | null = null

  function readyStore(): DesktopPreferencesStore {
    if (!store) throw new Error('Desktop preferences are not ready')
    return store
  }

  function current(): DesktopPreferences {
    return store?.get() ?? defaultPreferences(deps.capabilities())
  }

  function clearDndTimer(): void {
    if (dndTimer) clearTimeout(dndTimer)
    dndTimer = null
  }

  function scheduleDndExpiry(): void {
    clearDndTimer()
    const { dndEnabled, dndUntil } = current()
    if (!dndEnabled || dndUntil === null) return
    const delay = Math.min(Math.max(0, dndUntil - now()) + DND_EXPIRY_SLACK_MS, MAX_TIMER_MS)
    dndTimer = setTimeout(() => {
      dndTimer = null
      const announce = deps.onDndExpired()
      update({ dndEnabled: false, dndUntil: null })
      announce()
    }, delay)
    dndTimer.unref?.()
  }

  function change(write: (target: DesktopPreferencesStore) => DesktopPreferences): DesktopPreferences {
    const target = readyStore()
    const previous = applied ?? target.get()
    const next = write(target)
    if (isDeepStrictEqual(previous, next)) return next
    applied = next
    scheduleDndExpiry()
    deps.setLocale(next.locale)
    deps.onUpdated(previous, next)
    return next
  }

  function update(patch: unknown): DesktopPreferences {
    return change(target => target.update(patch))
  }

  return {
    start: () => {
      store ??= deps.openStore(deps.capabilities())
      applied ??= store.get()
      deps.setLocale(applied.locale)
    },
    current,
    update,
    adoptLegacySound: enabled => change(target => target.initializeLegacySound(enabled)),
    syncCapabilities: () => {
      if (!store) return null
      const preferences = store.get()
      const capabilities = deps.capabilities()
      if (sameCapabilities(preferences.visibilityCapabilities, capabilities)) return preferences
      const next = store.setVisibilityCapabilities(capabilities)
      deps.setLocale(next.locale)
      deps.onCapabilitiesChanged(next)
      return next
    },
    scheduleDndExpiry,
    dispose: clearDndTimer,
  }
}
