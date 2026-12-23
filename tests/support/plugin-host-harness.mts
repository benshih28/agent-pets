// 用假的 electron 模組載入真正的 PluginHostWindowController，記錄它對外做的每件事。
import { registerHooks } from 'node:module'
import type { PluginHostWindowController } from '../../electron/plugin-host-window.ts'
import { fakeProxiedSession } from './fake-proxied-session.mts'

type Listener = (...args: never[]) => void

class Emitter {
  private readonly listeners = new Map<string, Listener[]>()
  on(event: string, listener: Listener): void {
    this.listeners.set(event, [...this.listeners.get(event) ?? [], listener])
  }
  once(event: string, listener: Listener): void { this.on(event, listener) }
  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) (listener as (...values: unknown[]) => void)(...args)
  }
}

export interface FakePort {
  sent: Array<Record<string, unknown>>
  closed: boolean
  receive: (message: unknown) => void
}

export interface FakeHostWindow {
  destroyed: boolean
  finishLoad: () => void
  startLoading: () => void
  processGone: () => void
  close: () => void
}

interface Fake {
  windows: FakeHostWindow[]
  ports: FakePort[]
  memoryKb: number
  log: string[]
}

const fake: Fake = { windows: [], ports: [], memoryKb: 1_000, log: [] }

class BrowserWindow extends Emitter {
  destroyed = false
  readonly webContents = Object.assign(new Emitter(), {
    setWebRTCIPHandlingPolicy: () => {},
    setWindowOpenHandler: () => {},
    getOSProcessId: () => 1,
    postMessage: () => {},
  })
  constructor() {
    super()
    fake.windows.push({
      get destroyed() { return false },
      finishLoad: () => this.webContents.emit('did-finish-load'),
      startLoading: () => this.webContents.emit('did-start-loading'),
      processGone: () => this.webContents.emit('render-process-gone'),
      close: () => this.destroy(),
    })
  }
  isDestroyed(): boolean { return this.destroyed }
  loadURL(): Promise<void> { return Promise.resolve() }
  close(): void { this.destroy() }
  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('closed')
  }
}

class MessageChannelMain {
  readonly port1: Emitter & { start: () => void; close: () => void; postMessage: (message: Record<string, unknown>) => void }
  readonly port2 = {}
  constructor() {
    const emitter = new Emitter()
    const record: FakePort = { sent: [], closed: false, receive: data => emitter.emit('message', { data }) }
    fake.ports.push(record)
    this.port1 = Object.assign(emitter, {
      start: () => {},
      close: () => { record.closed = true },
      postMessage: (message: Record<string, unknown>) => {
        record.sent.push(message)
        fake.log.push(`post:${String(message.type)}:${String(message.pluginId ?? '')}`)
      },
    })
  }
}

const pluginSession = {
  ...fakeProxiedSession(),
  protocol: { handle: () => {} },
  setPermissionRequestHandler: () => {},
  setPermissionCheckHandler: () => {},
  on: () => {},
  webRequest: { onBeforeRequest: () => {} },
}

const electron = {
  app: { isPackaged: false, getAppMetrics: () => [{ pid: 1, memory: { privateBytes: fake.memoryKb } }] },
  BrowserWindow,
  MessageChannelMain,
  session: { fromPartition: () => pluginSession },
}

Object.assign(globalThis, { __agentPetsFakeElectron: electron, __dirname: '/app' })

registerHooks({
  resolve: (specifier, context, next) => specifier === 'electron'
    ? { url: 'agent-pets-fake:electron', shortCircuit: true }
    : next(specifier, context),
  load: (url, context, next) => url === 'agent-pets-fake:electron'
    ? {
        format: 'module',
        shortCircuit: true,
        source: 'const e = globalThis.__agentPetsFakeElectron\nexport const app = e.app, BrowserWindow = e.BrowserWindow, MessageChannelMain = e.MessageChannelMain, session = e.session',
      }
    : next(url, context),
})

export interface HostHarness {
  controller: PluginHostWindowController
  fake: Fake
  /** 目前有效的 token → pluginId。 */
  tokens: Map<string, string>
  clock: { now: number }
  port: () => FakePort | undefined
  window: () => FakeHostWindow | undefined
}

export async function createHostHarness(
  onRpc: (pluginId: string, request: unknown) => unknown = (_pluginId, request) => ({ id: (request as { id: string }).id, ok: true }),
): Promise<HostHarness> {
  const { PluginHostWindowController: Controller } = await import('../../electron/plugin-host-window.ts')
  const { PluginUiMessageGuard } = await import('../../electron/plugin-ui-messages.ts')
  fake.windows.length = 0
  fake.ports.length = 0
  fake.log.length = 0
  fake.memoryKb = 1_000
  const clock = { now: 1_000 }
  const tokens = new Map<string, string>()
  let sequence = 0
  const controller = new Controller({
    onRpc: (pluginId, request) => onRpc(pluginId, request),
    onPluginCrash: (pluginId, count, reason) => { fake.log.push(`crash:${pluginId}:${count}:${reason}`) },
    onPluginReset: pluginId => { fake.log.push(`reset:${pluginId}`) },
    getMemoryBudgetMb: () => 10,
    createPluginToken: pluginId => {
      const token = `123e4567-e89b-42d3-a456-${String(++sequence).padStart(12, '0')}`
      tokens.set(token, pluginId)
      fake.log.push(`create:${pluginId}`)
      return token
    },
    revokePluginToken: (pluginId, token) => {
      if (tokens.get(token) !== pluginId) throw new Error(`token of ${pluginId} revoked twice or never issued`)
      tokens.delete(token)
      fake.log.push(`revoke:${pluginId}`)
    },
    pluginRootForToken: () => null,
    messageGuard: new PluginUiMessageGuard(() => clock.now),
    now: () => clock.now,
  })
  return {
    controller, fake, tokens, clock,
    port: () => fake.ports.at(-1),
    window: () => fake.windows.at(-1),
  }
}
