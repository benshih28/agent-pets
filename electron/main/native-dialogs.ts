import type { BrowserWindow, Dialog, MessageBoxOptions, OpenDialogOptions, SaveDialogOptions } from 'electron'

type DialogApi = Pick<Dialog, 'showMessageBox' | 'showOpenDialog' | 'showSaveDialog'>
type Parent = BrowserWindow | undefined | null

export function createNativeDialogs(dialog: DialogApi) {
  let open = 0

  async function track<T>(show: () => Promise<T>): Promise<T> {
    open += 1
    try {
      return await show()
    } finally {
      open -= 1
    }
  }

  function parented(parent: Parent): BrowserWindow | null {
    return parent && !parent.isDestroyed() ? parent : null
  }

  return {
    isOpen: () => open > 0,
    showMessageBox(parent: Parent, options: MessageBoxOptions) {
      const window = parented(parent)
      return track(() => window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options))
    },
    showOpenDialog(parent: Parent, options: OpenDialogOptions) {
      const window = parented(parent)
      return track(() => window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options))
    },
    showSaveDialog(parent: Parent, options: SaveDialogOptions) {
      const window = parented(parent)
      return track(() => window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options))
    },
  }
}

export type NativeDialogs = ReturnType<typeof createNativeDialogs>
