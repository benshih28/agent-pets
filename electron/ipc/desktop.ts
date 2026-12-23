import type { DesktopPreferences } from '#shared/types/desktop.ts'
import type { PetWindowMode, PetWindowModeState } from '#shared/types/pet-window.ts'
import type { IpcGroupHandlers } from './register.ts'

export interface DesktopIpcDependencies {
  adoptLegacySound(enabled: boolean): DesktopPreferences
  updateDesktopPreferences(patch: unknown): DesktopPreferences
  currentPowerSaveState(): boolean
  petModeState(): PetWindowModeState
  setPetWindowMode(mode: PetWindowMode): void
  openLoginItemsSettings(): Promise<boolean>
}

export function createDesktopIpc(deps: DesktopIpcDependencies): IpcGroupHandlers<'desktop'> {
  return {
    setPetWindowMode: (_context, mode) => {
      if (mode !== 'normal' && mode !== 'mini') return deps.petModeState()
      deps.setPetWindowMode(mode)
      return deps.petModeState()
    },

    initializePetWindowMode: () => {
      return deps.petModeState()
    },

    initializeDesktopPreferences: (_context, legacySoundEnabled) => {
      return deps.adoptLegacySound(legacySoundEnabled === true)
    },

    setDesktopPreferences: (_context, patch) => {
      return deps.updateDesktopPreferences(patch)
    },

    // No payload: the URL is a constant in main, so the renderer cannot steer shell.openExternal.
    openLoginItemsSettings: async () => {
      return deps.openLoginItemsSettings()
    },

    getPowerSaveState: () => {
      return deps.currentPowerSaveState()
    },
  }
}
