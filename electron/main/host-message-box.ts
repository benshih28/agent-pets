import type { BrowserWindow, Dialog, MessageBoxOptions, MessageBoxReturnValue } from 'electron'

export interface HostMessageBoxDeps {
  dialog: Pick<Dialog, 'showMessageBox'>
  parent(): BrowserWindow | undefined
  setDialogOpen(open: boolean): void
}

// Windows 的訊息框會搶走面板焦點，沒有標記 dialogOpen 時 blur 會把面板（連同插件面板頁）收起來。
export function createHostMessageBox(deps: HostMessageBoxDeps): (options: MessageBoxOptions) => Promise<MessageBoxReturnValue> {
  let open = 0
  return async options => {
    const parent = deps.parent()
    open += 1
    deps.setDialogOpen(true)
    try {
      return await (parent ? deps.dialog.showMessageBox(parent, options) : deps.dialog.showMessageBox(options))
    } finally {
      open -= 1
      if (open === 0) deps.setDialogOpen(false)
    }
  }
}
