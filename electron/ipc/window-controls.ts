import type { BrowserWindow } from 'electron'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import type { PresentationStatusSnapshot } from '#shared/types/presentation.ts'
import { normalizePresentationStatus } from '../presentation-controller.ts'
import type { IpcGroupHandlers } from './register.ts'
import { recordOrEmpty } from '#shared/utils/value-guards.ts'
import { clamp, finiteNumber } from '#shared/utils/number.ts'
import { clampPetWindowDimension } from '#shared/utils/pet-window-size.ts'

const MAX_PANEL_REQUEST_PX = 20_000

export interface WindowControlsIpcDependencies {
  platform?: NodeJS.Platform
  getPetWindow(): Pick<BrowserWindow, 'setIgnoreMouseEvents'> | null
  getDesktopPreferences(): Pick<DesktopPreferences, 'rightClickHideEnabled'>
  setPanelBlurLock(lock: { pinned?: boolean; modal?: boolean }): void
  /** Never changes the user's own size. */
  requestPanelMinimum(size: { width: number; height: number } | null): void
  resetPanelSize(): void
  resizePet(size: { width: number; height: number }): void
  setPetContentHeight(height: number): void
  hidePetWindow(): void
  togglePanel(): void
  openPanel(): void
  hidePanel(): void
  quit(): void
  relaunch(): void
  exit(code: number): void
  publishPresentationStatus(status: PresentationStatusSnapshot): void
}

export function createWindowControlsIpc(deps: WindowControlsIpcDependencies): IpcGroupHandlers<'windowControls'> {
  return {
    setMousePassthrough: (_context, payload) => {
      const petWindow = deps.getPetWindow()
      if (!petWindow) return
      const data = recordOrEmpty(payload)
      const ignore = data.ignore
      if (typeof ignore !== 'boolean') return
      // Electron cannot forward mouse-move over an ignored window on Linux, so click-through could never be switched off again.
      if (ignore && (deps.platform ?? process.platform) === 'linux') return
      if (ignore) petWindow.setIgnoreMouseEvents(true, { forward: true })
      else petWindow.setIgnoreMouseEvents(false)
    },

    requestPetHide: () => {
      if (deps.getDesktopPreferences().rightClickHideEnabled) deps.hidePetWindow()
    },

    togglePanel: () => deps.togglePanel(),

    openPanel: () => deps.openPanel(),

    resizePanel: (_context, payload) => {
      const data = recordOrEmpty(payload)
      if (data.release === true) {
        deps.requestPanelMinimum(null)
        return
      }
      const height = finiteNumber(data.height)
      if (height === null) return
      deps.requestPanelMinimum({
        width: Math.round(clamp(finiteNumber(data.width) ?? 0, 0, MAX_PANEL_REQUEST_PX)),
        height: Math.round(clamp(height, 0, MAX_PANEL_REQUEST_PX)),
      })
    },

    resetPanelSize: () => deps.resetPanelSize(),

    setPanelBlurLock: (_context, payload) => {
      const data = recordOrEmpty(payload)
      const lock: { pinned?: boolean; modal?: boolean } = {}
      if (typeof data.pinned === 'boolean') lock.pinned = data.pinned
      if (typeof data.modal === 'boolean') lock.modal = data.modal
      if (Object.keys(lock).length > 0) deps.setPanelBlurLock(lock)
    },

    hidePanel: () => deps.hidePanel(),

    resizeWindow: (_context, payload) => {
      const data = recordOrEmpty(payload)
      const width = finiteNumber(data.width)
      const height = finiteNumber(data.height)
      if (width === null || height === null) return
      deps.resizePet({ width: clampPetWindowDimension(width), height: clampPetWindowDimension(height) })
    },

    reportContentHeight: (_context, payload) => {
      const height = finiteNumber(recordOrEmpty(payload).height)
      if (height !== null) deps.setPetContentHeight(Math.round(clamp(height, 40, 1_600)))
    },

    quitApp: () => deps.quit(),

    restartApp: () => {
      deps.relaunch()
      deps.exit(0)
    },

    publishPresentationStatus: (_context, payload) => deps.publishPresentationStatus(normalizePresentationStatus(payload)),
  }
}
