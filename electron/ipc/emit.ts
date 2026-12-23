import type { EventChannel } from '#shared/ipc/define.ts'

export interface EmitTarget {
  isDestroyed(): boolean
  webContents: { send(channel: string, ...args: unknown[]): void }
}

/** 對已銷毀的 webContents 送訊息會丟例外，所以判斷集中在這裡。 */
export function emit<Wire extends unknown[], Api extends unknown[]>(
  window: EmitTarget | null | undefined,
  event: EventChannel<Wire, Api>,
  ...payload: Wire
): void {
  if (window && !window.isDestroyed()) window.webContents.send(event.channel, ...payload)
}

export function broadcast<Wire extends unknown[], Api extends unknown[]>(
  windows: Iterable<EmitTarget | null | undefined>,
  event: EventChannel<Wire, Api>,
  ...payload: Wire
): void {
  for (const window of windows) emit(window, event, ...payload)
}
