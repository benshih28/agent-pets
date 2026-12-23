import type { BrowserWindow, MenuItemConstructorOptions } from 'electron'
import { buildPetContextMenuTemplate, type PetContextMenuActions, type PetContextMenuLabels } from '../pet-context-menu.ts'
import type { IpcGroupHandlers } from './register.ts'

export interface PetContextMenuIpcDependencies {
  getPetWindow(): BrowserWindow | null
  actions: PetContextMenuActions
  labels(): PetContextMenuLabels
  popup(template: MenuItemConstructorOptions[], window: BrowserWindow): void
}

export function createPetContextMenuIpc(deps: PetContextMenuIpcDependencies): IpcGroupHandlers<'petContextMenu'> {
  return {
    // The renderer only asks; what the menu contains and does is decided here.
    showPetContextMenu: () => {
      const petWindow = deps.getPetWindow()
      if (!petWindow) return
      deps.popup(buildPetContextMenuTemplate(deps.actions, deps.labels()), petWindow)
    },
  }
}
