import { isPluginErrorCode, type PluginErrorCode } from '../src/types/plugin.ts'
import { clonePluginThemeSnapshot, isPluginThemeSnapshot, type PluginThemeSnapshot } from '../src/types/plugin-theme.ts'
import { isRecord } from './value-guards.ts'

// preload 與主程序的 PluginPanelViewController 共用同一份白名單。
export const PLUGIN_PANEL_API_METHODS = Object.freeze([
  'feed.notify', 'pet.status', 'storage.get', 'storage.set', 'storage.remove',
  'settings.get', 'log.info', 'log.warn', 'log.error', 'net.fetch', 'ui.postMessage',
  'links.openExternal', 'theme.get', 'ports.list', 'ports.openInBrowser', 'ports.terminate',
] as const)
export type PluginPanelApiMethod = typeof PLUGIN_PANEL_API_METHODS[number]

export type PluginPanelApiErrorCode = PluginErrorCode

export interface PluginPanelApiTransport {
  invoke: (method: PluginPanelApiMethod, args: unknown[]) => Promise<unknown>
  onMessage: (listener: (data: unknown) => void) => () => void
  /** 未驗證，橋接層負責檢查。 */
  onThemeChange?: (listener: (snapshot: unknown) => void) => () => void
  consumeUserActivation?: () => boolean
}

export interface PluginPanelPublicApi {
  feed: { notify: (item: unknown) => Promise<unknown> }
  pet: { status: () => Promise<unknown> }
  storage: {
    get: (key: string) => Promise<unknown>
    set: (key: string, value: unknown) => Promise<unknown>
    remove: (key: string) => Promise<unknown>
  }
  settings: { get: () => Promise<unknown> }
  log: {
    info: (...values: unknown[]) => Promise<unknown>
    warn: (...values: unknown[]) => Promise<unknown>
    error: (...values: unknown[]) => Promise<unknown>
  }
  net: { fetch: (url: string, options?: unknown) => Promise<unknown> }
  links: { openExternal: (url: string) => Promise<{ opened: true }> }
  ports: {
    list: () => Promise<unknown>
    openInBrowser: (id: string) => Promise<{ opened: true }>
    terminate: (id: string) => Promise<{ result: 'terminated' | 'still_listening' | 'cancelled' | 'gone' }>
  }
  ui: {
    postMessage: (data: unknown) => Promise<{ delivered: boolean }>
    onMessage: (callback: (data: unknown) => void) => () => void
  }
  theme: {
    get: () => Promise<PluginThemeSnapshot>
    onDidChange: (callback: (snapshot: PluginThemeSnapshot) => void) => () => void
  }
}

const PANEL_METHODS: ReadonlySet<string> = new Set(PLUGIN_PANEL_API_METHODS)

function codedError(code: PluginPanelApiErrorCode): Error & { code: PluginPanelApiErrorCode } {
  return Object.assign(new Error(code), { code })
}

function unwrapResponse(response: unknown): unknown {
  if (!isRecord(response) || typeof response.ok !== 'boolean') throw codedError('invalid_request')
  if (response.ok) return response.value
  const code = isPluginErrorCode(response.error) ? response.error : 'invalid_request'
  throw codedError(code)
}

export function createPluginPanelPublicApi(transport: PluginPanelApiTransport): PluginPanelPublicApi {
  const invoke = async (method: PluginPanelApiMethod, args: unknown[]): Promise<unknown> => {
    if (!PANEL_METHODS.has(method)) throw codedError('not_permitted')
    try { return unwrapResponse(await transport.invoke(method, args)) } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && isPluginErrorCode(error.code)) throw error
      throw codedError('disabled')
    }
  }
  return Object.freeze({
    feed: Object.freeze({ notify: (item: unknown) => invoke('feed.notify', [item]) }),
    pet: Object.freeze({ status: () => invoke('pet.status', []) }),
    storage: Object.freeze({
      get: (key: string) => invoke('storage.get', [key]),
      set: (key: string, value: unknown) => invoke('storage.set', [key, value]),
      remove: (key: string) => invoke('storage.remove', [key]),
    }),
    settings: Object.freeze({ get: () => invoke('settings.get', []) }),
    log: Object.freeze({
      info: (...values: unknown[]) => invoke('log.info', [values]),
      warn: (...values: unknown[]) => invoke('log.warn', [values]),
      error: (...values: unknown[]) => invoke('log.error', [values]),
    }),
    net: Object.freeze({
      fetch: (url: string, options?: unknown) => invoke('net.fetch', options === undefined ? [url] : [url, options]),
    }),
    links: Object.freeze({
      openExternal: async (url: string) => await invoke('links.openExternal', [
        url,
        transport.consumeUserActivation?.() === true,
      ]) as { opened: true },
    }),
    ports: Object.freeze({
      list: () => invoke('ports.list', []),
      openInBrowser: async (id: string) => await invoke('ports.openInBrowser', [
        id,
        transport.consumeUserActivation?.() === true,
      ]) as { opened: true },
      terminate: async (id: string) => await invoke('ports.terminate', [
        id,
        transport.consumeUserActivation?.() === true,
      ]) as { result: 'terminated' | 'still_listening' | 'cancelled' | 'gone' },
    }),
    ui: Object.freeze({
      postMessage: async (data: unknown) => await invoke('ui.postMessage', [data]) as { delivered: boolean },
      onMessage: (callback: (data: unknown) => void) => {
        if (typeof callback !== 'function') throw codedError('invalid_request')
        return transport.onMessage(data => {
          try { callback(data) } catch {}
        })
      },
    }),
    theme: Object.freeze({
      get: async () => {
        const value = await invoke('theme.get', [])
        if (!isPluginThemeSnapshot(value)) throw codedError('invalid_request')
        return clonePluginThemeSnapshot(value)
      },
      onDidChange: (callback: (snapshot: PluginThemeSnapshot) => void) => {
        if (typeof callback !== 'function') throw codedError('invalid_request')
        if (!transport.onThemeChange) return () => {}
        return transport.onThemeChange(value => {
          if (!isPluginThemeSnapshot(value)) return
          try { callback(clonePluginThemeSnapshot(value)) } catch {}
        })
      },
    }),
  })
}
