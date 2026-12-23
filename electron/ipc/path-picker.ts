import type { BrowserWindow, OpenDialogOptions, SaveDialogOptions } from 'electron'
import { liveWindow } from '../main/window-pair.ts'
import type { NativeDialogs } from '../main/native-dialogs.ts'
import type { IpcErrorCode } from '#shared/types/ipc.ts'

export type PickedPath =
  | { status: 'picked'; path: string }
  | { status: 'no_window' | 'busy' | 'cancelled' }
  | { status: 'failed'; error: unknown }

/** 讓使用者選一個路徑：視窗必須還在，而且一次只開一個對話框。各 IPC 只負責把結果換成自己的錯誤碼。 */
export interface PathPicker {
  open(options: OpenDialogOptions): Promise<PickedPath>
  save(options: SaveDialogOptions): Promise<PickedPath>
}

/** 對話框每次都附在當下的 `owner()` 上；它是 null 或已銷毀時不顯示。 */
export function createPathPicker(
  dialogs: Pick<NativeDialogs, 'isOpen' | 'showOpenDialog' | 'showSaveDialog'>,
  owner: () => BrowserWindow | null,
): PathPicker {
  async function pick(show: (window: BrowserWindow) => Promise<string | undefined>): Promise<PickedPath> {
    const window = liveWindow(owner())
    if (!window) return { status: 'no_window' }
    if (dialogs.isOpen()) return { status: 'busy' }
    try {
      const path = await show(window)
      return path ? { status: 'picked', path } : { status: 'cancelled' }
    } catch (error) {
      return { status: 'failed', error }
    }
  }

  return {
    open: options => pick(async window => {
      const { canceled, filePaths } = await dialogs.showOpenDialog(window, options)
      return canceled ? undefined : filePaths[0]
    }),
    save: options => pick(async window => {
      const { canceled, filePath } = await dialogs.showSaveDialog(window, options)
      return canceled ? undefined : filePath
    }),
  }
}

/** 插件與佈景的 IPC 對「沒有選到路徑」的回應；`failed` 是系統對話框本身出錯時的錯誤碼。 */
export function pickFailure(status: Exclude<PickedPath['status'], 'picked'>, failed: IpcErrorCode) {
  switch (status) {
    case 'no_window': return { ok: false, error: 'plugin_service_unavailable' } as const
    case 'busy': return { ok: false, error: 'dialog_unavailable' } as const
    case 'failed': return { ok: false, error: failed } as const
    case 'cancelled': return { ok: false, error: 'cancelled', cancelled: true } as const
  }
}
