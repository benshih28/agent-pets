import { IPC, type ElectronAPI } from './contract.ts'
import type { EventChannel, InvokeChannel, SendChannel } from './define.ts'

/** preload 用到的 ipcRenderer 部分。 */
export interface IpcRendererPort {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  send(channel: string, ...args: unknown[]): void
  on(channel: string, listener: (event: unknown, ...payload: unknown[]) => void): unknown
  removeListener(channel: string, listener: (event: unknown, ...payload: unknown[]) => void): unknown
}

type Channel = InvokeChannel | SendChannel | EventChannel
type Callback = (...args: unknown[]) => void

function bind(port: IpcRendererPort, definition: Channel): (...args: never[]) => unknown {
  if (definition.kind === 'event') {
    const dispatch = definition.dispatch as ((callback: Callback, ...payload: unknown[]) => void) | undefined
    return (callback: Callback) => {
      const listener = (_event: unknown, ...payload: unknown[]) => {
        if (dispatch) dispatch(callback, ...payload)
        else callback(...payload)
      }
      port.on(definition.channel, listener)
      return () => { port.removeListener(definition.channel, listener) }
    }
  }
  const encode = definition.encode as ((...args: unknown[]) => unknown[] | null) | undefined
  return (...args: unknown[]) => {
    const wire = encode ? encode(...args) : args
    if (definition.kind === 'invoke') return port.invoke(definition.channel, ...(wire ?? []))
    if (wire) port.send(definition.channel, ...wire)
  }
}

export function createRendererApi(port: IpcRendererPort): ElectronAPI {
  const members = Object.values(IPC).flatMap(group => Object.entries(group) as Array<[string, Channel]>)
  return Object.fromEntries(members.map(([name, definition]) => [name, bind(port, definition)])) as unknown as ElectronAPI
}
