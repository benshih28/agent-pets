import type { DesktopPreferences } from '#shared/types/desktop.ts'
import type { PetPlacement } from './pet-placement.ts'

export interface PreferenceEffectDeps {
  placement: Pick<PetPlacement, 'mode' | 'applyMode'>
  visibility: {
    applyCaptureProtection(): void
    applyMacFullscreenPolicy(): void
    applyFullscreenState(): void
    refreshFullscreenDetector(): void
  }
  permission: { applyClaudeRespond(next: DesktopPreferences): void; scheduleSync(): void }
  presentation: { clear(): void }
  growth: { reconcileFromHistory(): void }
  broadcasts: { preferences(next: DesktopPreferences): void }
  /** 插件服務無法使用時為 null。 */
  feed(): { onVisibilityChanged(): void } | null
  rebuildTray(): void
}

/** 偏好變更的副作用，依序執行。 */
export function applyPreferenceEffects(deps: PreferenceEffectDeps, previous: DesktopPreferences, next: DesktopPreferences): void {
  const changed = (...keys: Array<keyof DesktopPreferences>) => keys.some(key => previous[key] !== next[key])
  if (changed('dndEnabled')) deps.feed()?.onVisibilityChanged()
  if (changed('claudePermissionRespondEnabled', 'claudePermissionWaitSeconds')) deps.permission.applyClaudeRespond(next)
  if (!next.edgeModeEnabled && deps.placement.mode() === 'edge') deps.placement.applyMode({ mode: 'normal' })
  deps.visibility.applyCaptureProtection()
  deps.visibility.applyMacFullscreenPolicy()
  deps.visibility.applyFullscreenState()
  deps.visibility.refreshFullscreenDetector()
  if (!next.presentationMcpEnabled || next.dndEnabled) deps.presentation.clear()
  deps.rebuildTray()
  deps.broadcasts.preferences(next)
  deps.permission.scheduleSync()
  if (changed('achievementsEnabled') && next.achievementsEnabled) deps.growth.reconcileFromHistory()
}
