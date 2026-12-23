import type { IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron'
import { IPC } from '#shared/ipc/contract.ts'
import type { EventChannel, InvokeChannel, SendChannel } from '#shared/ipc/define.ts'
import type { TrustedWindow, TrustedWindows } from '../../electron/ipc/register.ts'
import { fakeBrowserWindow, fakeIpcMainInvokeEvent } from './fake-electron.mts'

const TRUSTED_URL = 'file:///app/index.html'

/** 事件來源是某個 webContents 的主 frame；`url` 用來模擬被導到別處的頁面。 */
export function fakeIpcSource(url = TRUSTED_URL): IpcMainInvokeEvent {
  const mainFrame = { url } as unknown as WebFrameMain
  const sender = { mainFrame, isDestroyed: () => false, send: () => undefined } as unknown as WebContents
  return fakeIpcMainInvokeEvent({ sender, senderFrame: mainFrame })
}

const sources: Record<TrustedWindow, IpcMainInvokeEvent> = { pet: fakeIpcSource(), panel: fakeIpcSource() }
const windowOf = (name: TrustedWindow) => fakeBrowserWindow({ isDestroyed: () => false, webContents: sources[name].sender })
const windows = { pet: windowOf('pet'), panel: windowOf('panel') }

/** 走真正的 registerIpc 寄件者驗證，只有視窗是假的。 */
export const ipcWindows: TrustedWindows = {
  pet: () => windows.pet,
  panel: () => windows.panel,
  isTrustedUrl: url => url === TRUSTED_URL,
}

export function ipcEvent(sender: TrustedWindow): IpcMainInvokeEvent {
  return sources[sender]
}

export const ipcDefinitions = Object.values(IPC)
  .flatMap(group => Object.values(group) as Array<InvokeChannel | SendChannel | EventChannel>)

/** 契約允許的寄件者；測行為的案例用它，寄件者規則由 ipc-contract.test.mts 窮舉。 */
export function trustedIpcEvent(channel: string): IpcMainInvokeEvent {
  const definition = ipcDefinitions.find(item => item.kind !== 'event' && item.channel === channel)
  if (!definition || definition.kind === 'event') throw new Error(`Unknown IPC channel: ${channel}`)
  return ipcEvent(definition.sender === 'app' ? 'pet' : definition.sender)
}
