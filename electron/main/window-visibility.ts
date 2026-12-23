import type { BrowserWindow } from 'electron'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import type { DesktopVisibilityCapabilities } from '#shared/types/desktop-visibility.ts'
import { desktopVisibilityCapabilitiesForPlatform, macVisibleOnFullScreen } from '../desktop-visibility.ts'
import type { WindowsFullscreenDetector, WindowsFullscreenState } from '../windows-fullscreen-detector.ts'
import { nativeWindowHandleToPointer } from '../windows-fullscreen-win32.ts'
import { liveWindow, type WindowPair } from './window-pair.ts'

type WindowName = 'pet' | 'panel'

export interface WindowVisibilityDeps {
  windows: WindowPair
  platform: NodeJS.Platform
  contentProtectionSupported: boolean
  preferences(): DesktopPreferences
  /** 偵測器的可用狀態變了就更新偏好裡的能力欄位；偏好還沒就緒時回傳 null。 */
  syncCapabilities(): DesktopPreferences | null
  hasActivePermissionRequests(): boolean
  hasPermissionAttention(): boolean
  onVisibilityChanged(): void
  createFullscreenDetector(onChange: (state: WindowsFullscreenState) => void): WindowsFullscreenDetector
  logError(message: string, error: unknown): void
}

/** 決定視窗在全螢幕、螢幕擷取時能不能被看到；也是「被全螢幕自動隱藏」標記的唯一擁有者。 */
export interface WindowVisibility {
  capabilities(): DesktopVisibilityCapabilities
  startFullscreenDetector(): void
  refreshFullscreenDetector(): void
  /** 視窗建立或消失後，偵測器要改看新的視窗。 */
  syncTargets(): void
  applyCaptureProtection(): void
  applyMacFullscreenPolicy(): void
  applyFullscreenState(): void
  isPetHiddenByFullscreen(): boolean
  isPanelDisplayFullscreen(): boolean
  /** 使用者自己顯示或隱藏視窗後，離開全螢幕時就不該再替他還原。 */
  forgetAutoHidden(window: WindowName): void
  onPetCreated(): void
  onClosed(window: WindowName): void
  dispose(): void
}

const NOT_FULLSCREEN: WindowsFullscreenState = { petDisplayFullscreen: false, panelDisplayFullscreen: false }

export function createWindowVisibility(deps: WindowVisibilityDeps): WindowVisibility {
  const { windows, platform } = deps
  const autoHidden = new Set<WindowName>()
  let detector: WindowsFullscreenDetector | null = null
  let fullscreen = NOT_FULLSCREEN
  let captureProtection: boolean | null = null

  function restoreAutoHidden(name: WindowName): void {
    if (!autoHidden.delete(name)) return
    const window = liveWindow(windows[name]())
    if (window && !window.isVisible()) window.showInactive()
  }

  function followFullscreen(name: WindowName, displayFullscreen: boolean): void {
    if (!displayFullscreen) {
      restoreAutoHidden(name)
      return
    }
    const window = liveWindow(windows[name]())
    if (!window?.isVisible()) return
    autoHidden.add(name)
    window.hide()
  }

  function applyFullscreenState(): void {
    deps.onVisibilityChanged()
    if (platform !== 'win32') return
    const preferences = deps.syncCapabilities() ?? deps.preferences()
    const enabled = preferences.visibilityCapabilities.fullscreenAutoHide.supported
      && preferences.fullscreenAutoHideEnabled
      && !deps.hasActivePermissionRequests()
    followFullscreen('pet', enabled && fullscreen.petDisplayFullscreen)
    followFullscreen('panel', enabled && fullscreen.panelDisplayFullscreen)
  }

  function nativeHandle(window: BrowserWindow | null): bigint | null {
    const live = liveWindow(window)
    if (!live) return null
    try {
      return nativeWindowHandleToPointer(live.getNativeWindowHandle())
    } catch (error) {
      deps.logError('Failed to read a Windows native window handle', error)
      return null
    }
  }

  function applyCaptureProtection(): void {
    const window = liveWindow(windows.pet())
    if (!window) return
    const preferences = deps.preferences()
    if (!preferences.visibilityCapabilities.captureExclusion.supported) {
      captureProtection = null
      return
    }
    if (typeof window.setContentProtection !== 'function') return
    const enabled = preferences.captureExclusionEnabled
    // A new window is unprotected by default: skip a redundant setContentProtection(false), but still disable once after an earlier enable.
    if ((captureProtection ?? false) === enabled) return
    try {
      // Only the pet window is excluded; the panel stays capturable.
      window.setContentProtection(enabled)
      captureProtection = enabled
    } catch (error) {
      deps.logError('Failed to apply pet capture protection', error)
    }
  }

  function applyMacFullscreenPolicy(): void {
    if (platform !== 'darwin') return
    const preferences = deps.preferences()
    if (!preferences.visibilityCapabilities.fullscreenAutoHide.supported) return
    const visibleOnFullScreen = macVisibleOnFullScreen(preferences.fullscreenAutoHideEnabled, deps.hasPermissionAttention())
    for (const window of windows.all()) {
      try {
        // Keep Electron's default process-type handling: skipTransformProcessType is only safe for a known UIElement app, which Agent Pets is not.
        liveWindow(window)?.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen })
      } catch (error) {
        deps.logError('Failed to apply macOS fullscreen visibility policy', error)
      }
    }
  }

  function startFullscreenDetector(): void {
    if (platform !== 'win32' || detector) return
    detector = deps.createFullscreenDetector(state => {
      fullscreen = state
      applyFullscreenState()
    })
    if (!detector.start()) console.warn('Windows fullscreen auto-hide is unavailable; keeping the setting disabled')
  }

  return {
    capabilities: () => desktopVisibilityCapabilitiesForPlatform(platform, deps.contentProtectionSupported, detector?.available === true),
    startFullscreenDetector,
    refreshFullscreenDetector: () => detector?.refresh(),
    syncTargets: () => detector?.setTargetWindows({ pet: nativeHandle(windows.pet()), panel: nativeHandle(windows.panel()) }),
    applyCaptureProtection,
    applyMacFullscreenPolicy,
    applyFullscreenState,
    isPetHiddenByFullscreen: () => autoHidden.has('pet') || fullscreen.petDisplayFullscreen,
    isPanelDisplayFullscreen: () => platform === 'win32' && fullscreen.panelDisplayFullscreen,
    forgetAutoHidden: window => { autoHidden.delete(window) },
    onPetCreated: () => {
      captureProtection = null
      applyCaptureProtection()
      applyMacFullscreenPolicy()
    },
    onClosed: window => {
      autoHidden.delete(window)
      if (window === 'pet') captureProtection = null
    },
    dispose: () => {
      detector?.stop()
      detector = null
      autoHidden.clear()
    },
  }
}
