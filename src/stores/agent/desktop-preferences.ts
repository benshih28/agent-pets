// 主程序是桌面偏好的唯一真相（Tray 與兩個視窗才會一致）；renderer 只保存鏡像。
import { computed, ref, type Ref } from 'vue'
import { backend } from '#src/backend.ts'
import { setLocale as applyLocale } from '#src/i18n.ts'
import type { AgentSession } from '#shared/types/agent.ts'
import type { DesktopPreferences, DesktopPreferencesPatch, LaunchAtStartupStatus } from '#shared/types/desktop.ts'
import type { DesktopVisibilityCapabilities } from '#shared/types/desktop-visibility.ts'
import type { AppLocale } from '#shared/types/locale.ts'
import { CLAUDE_PERMISSION_WAIT_DEFAULT_SECONDS } from '#shared/types/permission.ts'
import { SOUND_DEFAULTS } from '#shared/types/sound.ts'
import { isDesktopEffectActive } from '#src/utils/desktop-effects.ts'
import { readStored, writeStored } from '#src/utils/local-storage.ts'
import { STORAGE_KEYS } from '#src/utils/storage-keys.ts'

/** 主程序偏好在 renderer 的鏡像與送達前的預設值；store 成員名就是這些 key。 */
const MIRROR_DEFAULTS = Object.freeze({
  soundEnabled: SOUND_DEFAULTS.soundEnabled,
  soundVolume: SOUND_DEFAULTS.soundVolume,
  soundOnPermission: SOUND_DEFAULTS.soundOnPermission,
  soundOnError: SOUND_DEFAULTS.soundOnError,
  soundOnSuccess: SOUND_DEFAULTS.soundOnSuccess,
  dndEnabled: false,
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
  launchAtStartup: false,
  launchAtStartupSupported: false,
  launchAtStartupStatus: 'unsupported' as LaunchAtStartupStatus,
}) satisfies Partial<DesktopPreferences>

type MirrorKey = keyof typeof MIRROR_DEFAULTS
type SettableKey = MirrorKey & keyof DesktopPreferencesPatch
type PreferenceMirrors = { [K in MirrorKey]: Ref<DesktopPreferences[K]> }
const MIRROR_KEYS = Object.keys(MIRROR_DEFAULTS) as MirrorKey[]

export interface DesktopPreferencesDeps {
  reactionsEnabled: Ref<boolean>
  bubbleEnabled: Ref<boolean>
  ambientEnabled: Ref<boolean>
  activityBubbleEnabled: Ref<boolean>
  /** 以下三個模組在偏好設定之後才建立，用函式延後到呼叫時才解析。 */
  clearUnreadResults: () => void
  clearPresentation: () => void
  clearMcpPresentation: () => void
}

export function useDesktopPreferences(deps: DesktopPreferencesDeps) {
  const { reactionsEnabled, bubbleEnabled, ambientEnabled, activityBubbleEnabled } = deps

  const mirrors = Object.fromEntries(
    MIRROR_KEYS.map(key => [key, ref(MIRROR_DEFAULTS[key])]),
  ) as unknown as PreferenceMirrors
  const {
    soundEnabled,
    dndEnabled,
    permissionBubbleEnabled,
    completionMarkersEnabled,
    sessionJumpEnabled,
    sessionJumpSwitchAppEnabled,
    launchAtStartupSupported,
  } = mirrors
  // 主程序的偏好送達前先用 localStorage 快取。
  soundEnabled.value = readStored(STORAGE_KEYS.sound)
  const desktopVisibilityCapabilities = ref<DesktopVisibilityCapabilities>({
    captureExclusion: { supported: false, mode: 'unsupported' },
    fullscreenAutoHide: { supported: false, mode: 'unsupported' },
  })
  const desktopPreferencesReady = ref(false)
  const reactionsActive = computed(() => isDesktopEffectActive(
    desktopPreferencesReady.value,
    dndEnabled.value,
    reactionsEnabled.value,
  ))
  const bubbleActive = computed(() => isDesktopEffectActive(
    desktopPreferencesReady.value,
    dndEnabled.value,
    bubbleEnabled.value,
  ))
  const ambientActive = computed(() => isDesktopEffectActive(
    desktopPreferencesReady.value,
    dndEnabled.value,
    ambientEnabled.value,
  ))
  const activityBubbleActive = computed(() => bubbleActive.value && activityBubbleEnabled.value)
  // Presentation-only preference; it never changes Broker or adapter state.
  const permissionBubbleActive = computed(() => (
    desktopPreferencesReady.value && permissionBubbleEnabled.value
  ))

  function setSoundEnabled(enabled: boolean) {
    soundEnabled.value = enabled
    writeStored(STORAGE_KEYS.sound, enabled)
    updateDesktopPreferences({ soundEnabled: enabled })
  }

  function setSoundOption(patch: Pick<DesktopPreferencesPatch, 'soundVolume' | 'soundOnPermission' | 'soundOnError' | 'soundOnSuccess'>) {
    updateDesktopPreferences(patch)
  }

  function applyDesktopPreferences(preferences: DesktopPreferences) {
    applyLocale(preferences.locale)
    for (const key of MIRROR_KEYS) {
      (mirrors[key] as Ref<unknown>).value = preferences[key] ?? MIRROR_DEFAULTS[key]
    }
    if (!completionMarkersEnabled.value) deps.clearUnreadResults()
    desktopVisibilityCapabilities.value = preferences.visibilityCapabilities
    desktopPreferencesReady.value = true
    writeStored(STORAGE_KEYS.sound, preferences.soundEnabled)
    if (preferences.dndEnabled) deps.clearPresentation()
    else if (!preferences.presentationMcpEnabled) deps.clearMcpPresentation()
  }

  async function initializeDesktopPreferences() {
    const api = backend()
    if (!api) {
      desktopPreferencesReady.value = true
      return
    }
    try {
      applyDesktopPreferences(
        await api.initializeDesktopPreferences(soundEnabled.value),
      )
    } catch {
      console.error('Failed to initialize desktop preferences')
    }
  }

  function updateDesktopPreferences(patch: DesktopPreferencesPatch) {
    const api = backend()
    if (!api) return
    void api.setDesktopPreferences(patch)
      .then(applyDesktopPreferences)
      .catch(() => {
        console.error('Failed to update desktop preferences')
        void initializeDesktopPreferences()
      })
  }

  /** 樂觀更新鏡像，再交給主程序；`before` 放各偏好自己的副作用。 */
  function mirrorSetter<K extends SettableKey>(key: K, before?: (value: DesktopPreferences[K]) => void) {
    return (value: DesktopPreferences[K]): void => {
      (mirrors[key] as Ref<DesktopPreferences[K]>).value = value
      before?.(value)
      updateDesktopPreferences({ [key]: value } as DesktopPreferencesPatch)
    }
  }

  const setDndEnabled = mirrorSetter('dndEnabled')
  const setNotificationsEnabled = mirrorSetter('notificationsEnabled')
  const setPermissionBubbleEnabled = mirrorSetter('permissionBubbleEnabled')
  const setClaudePermissionRespondEnabled = mirrorSetter('claudePermissionRespondEnabled')
  const setClaudePermissionWaitSeconds = mirrorSetter('claudePermissionWaitSeconds')
  const setPresentationMcpEnabled = mirrorSetter('presentationMcpEnabled', (enabled) => {
    if (!enabled) deps.clearMcpPresentation()
  })
  const setAchievementsEnabled = mirrorSetter('achievementsEnabled')
  const setEdgeModeEnabled = mirrorSetter('edgeModeEnabled')
  const setShimejiEnabled = mirrorSetter('shimejiEnabled')
  const setRightClickHideEnabled = mirrorSetter('rightClickHideEnabled')
  const setCompletionMarkersEnabled = mirrorSetter('completionMarkersEnabled', (enabled) => {
    if (!enabled) deps.clearUnreadResults()
  })
  const setSessionJumpEnabled = mirrorSetter('sessionJumpEnabled')
  const setSessionJumpSwitchAppEnabled = mirrorSetter('sessionJumpSwitchAppEnabled')
  const applyCaptureExclusion = mirrorSetter('captureExclusionEnabled')
  const applyFullscreenAutoHide = mirrorSetter('fullscreenAutoHideEnabled')
  const applyLaunchAtStartup = mirrorSetter('launchAtStartup')

  function setCaptureExclusionEnabled(enabled: boolean) {
    if (desktopVisibilityCapabilities.value.captureExclusion.supported) applyCaptureExclusion(enabled)
  }

  function setFullscreenAutoHideEnabled(enabled: boolean) {
    if (desktopVisibilityCapabilities.value.fullscreenAutoHide.supported) applyFullscreenAutoHide(enabled)
  }

  function canSwitchToSessionApp(session: Pick<AgentSession, 'host'> | undefined): boolean {
    return Boolean(sessionJumpEnabled.value && sessionJumpSwitchAppEnabled.value && session?.host?.switchable)
  }

  function setLocalePreference(next: AppLocale) {
    const applied = applyLocale(next)
    updateDesktopPreferences({ locale: applied })
  }

  function setLaunchAtStartup(enabled: boolean) {
    if (launchAtStartupSupported.value) applyLaunchAtStartup(enabled)
  }

  function openLoginItemsSettings() {
    void backend()?.openLoginItemsSettings().catch(() => {})
  }

  return {
    ...mirrors,
    desktopVisibilityCapabilities,
    desktopPreferencesReady,
    reactionsActive,
    bubbleActive,
    ambientActive,
    activityBubbleActive,
    permissionBubbleActive,
    setSoundEnabled,
    setSoundOption,
    applyDesktopPreferences,
    initializeDesktopPreferences,
    setDndEnabled,
    setNotificationsEnabled,
    setPermissionBubbleEnabled,
    setClaudePermissionRespondEnabled,
    setClaudePermissionWaitSeconds,
    setPresentationMcpEnabled,
    setAchievementsEnabled,
    setEdgeModeEnabled,
    setShimejiEnabled,
    setCaptureExclusionEnabled,
    setFullscreenAutoHideEnabled,
    setRightClickHideEnabled,
    setCompletionMarkersEnabled,
    setSessionJumpEnabled,
    setSessionJumpSwitchAppEnabled,
    canSwitchToSessionApp,
    setLocalePreference,
    setLaunchAtStartup,
    openLoginItemsSettings,
  }
}
