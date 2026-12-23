import type { BrowserWindow, IpcMain, IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { IPC } from '#shared/ipc/contract.ts'
import type { EventChannel, InvokeChannel, IpcSender, MainHandler, SendChannel } from '#shared/ipc/define.ts'

export type TrustedWindow = Exclude<IpcSender, 'app'>

export interface IpcContext {
  /** 由 webContents 身分判斷，renderer 無法偽造。 */
  sender: TrustedWindow
}

type Groups = typeof IPC
type RequestMember<Group> = { [Name in keyof Group]: Group[Name] extends EventChannel<infer _Wire, infer _Api> ? never : Name }[keyof Group]
export type IpcGroupHandlers<Name extends keyof Groups> = {
  [Member in RequestMember<Groups[Name]>]: MainHandler<Groups[Name][Member], IpcContext>
}
type RequestGroup = { [Name in keyof Groups]: [RequestMember<Groups[Name]>] extends [never] ? never : Name }[keyof Groups]
/** 契約表每個 invoke／send 都要有 handler；漏掉或多出來都無法編譯。 */
export type IpcHandlers = { [Name in RequestGroup]: IpcGroupHandlers<Name> }

type SenderEvent = Pick<IpcMainEvent | IpcMainInvokeEvent, 'sender' | 'senderFrame'>

export interface TrustedWindows {
  pet(): BrowserWindow | null
  panel(): BrowserWindow | null
  isTrustedUrl(url: string): boolean
}

export function resolveIpcSender(event: SenderEvent, windows: TrustedWindows): TrustedWindow | null {
  const frame = event.senderFrame
  if (!frame || frame !== event.sender.mainFrame || !windows.isTrustedUrl(frame.url)) return null
  for (const name of ['pet', 'panel'] as const) {
    const window = windows[name]()
    if (window && !window.isDestroyed() && window.webContents === event.sender) return name
  }
  return null
}

type AnyHandler = (context: IpcContext, ...args: unknown[]) => unknown

/**
 * 唯一註冊 electronAPI 頻道的地方：先驗證寄件者，handler 才會執行。
 * 視窗載入前就註冊；服務就緒前 invoke 會等待，send 則丟棄（重播過時的拖曳或縮放沒有意義）。
 * 完整性由 `IpcHandlers` 保證：主程序的組裝處回傳這個型別，漏一個就無法編譯。
 * `ready` 一定要 settle，否則 renderer 會一直等。
 */
export function registerIpc(
  ipcMain: Pick<IpcMain, 'handle' | 'on'>,
  windows: TrustedWindows,
  handlers: Partial<IpcHandlers>,
  ready: Promise<unknown> | null = null,
): void {
  let isReady = ready === null
  const settled = ready?.catch(() => undefined).then(() => { isReady = true })
  const rejectedChannels = new Set<string>()
  const authorize = (event: SenderEvent, allowed: IpcSender): IpcContext | null => {
    const sender = resolveIpcSender(event, windows)
    return sender && (allowed === 'app' || allowed === sender) ? { sender } : null
  }
  for (const [group, members] of Object.entries(handlers) as Array<[RequestGroup, Record<string, AnyHandler>]>) {
    const definitions = IPC[group] as unknown as Record<string, InvokeChannel | SendChannel>
    for (const [member, handler] of Object.entries(members)) {
      const { kind, channel, sender } = definitions[member]
      if (kind === 'invoke') {
        ipcMain.handle(channel, (event, ...args: unknown[]) => {
          const context = authorize(event, sender)
          if (!context) throw new Error('Unauthorized IPC sender')
          return isReady ? handler(context, ...args) : settled!.then(() => handler(context, ...args))
        })
        continue
      }
      ipcMain.on(channel, (event, ...args: unknown[]) => {
        const context = authorize(event, sender)
        if (!context) {
          if (!rejectedChannels.has(channel)) console.warn(`Rejected IPC message from an untrusted sender: ${channel}`)
          rejectedChannels.add(channel)
          return
        }
        if (isReady) handler(context, ...args)
      })
    }
  }
}
