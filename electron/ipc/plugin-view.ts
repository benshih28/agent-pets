import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'
import { PLUGIN_IPC } from '#shared/ipc/plugin-contract.ts'

/** 兩個方法都會再確認 sender 是目前開啟的插件頁面。 */
export interface PluginViewIpcController {
  handleApiRequest(sender: WebContents, method: unknown, args: unknown): unknown
  initialTheme(sender: WebContents): unknown
}

const isMainFrame = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => event.senderFrame === event.sender.mainFrame

export function registerPluginViewIpc(
  ipcMain: Pick<IpcMain, 'handle' | 'on'>,
  getController: () => PluginViewIpcController | null,
): void {
  const { api, initialTheme } = PLUGIN_IPC
  // sendSync 一定要設定 returnValue，否則頁面會卡住。
  ipcMain.on(initialTheme.channel, event => {
    let snapshot: unknown = null
    try {
      if (isMainFrame(event)) snapshot = getController()?.initialTheme(event.sender) ?? null
    } catch {}
    event.returnValue = snapshot ?? initialTheme.denied
  })
  ipcMain.handle(api.channel, (event, method: unknown, args: unknown) => {
    if (!isMainFrame(event)) return api.denied
    return getController()?.handleApiRequest(event.sender, method, args) ?? { ok: false, error: 'disabled' }
  })
}
