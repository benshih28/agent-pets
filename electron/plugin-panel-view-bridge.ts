import { CodedError } from './coded-error.ts'
import { isPluginErrorCode, type PluginErrorCode } from '#shared/types/plugin-errors.ts'
import { isAppLocale, type AppLocale } from '#shared/types/locale.ts'
import type { PluginDataTopic } from '#shared/types/plugin-data.ts'
import { clonePluginThemeSnapshot, isPluginThemeSnapshot, type PluginThemeSnapshot } from '#shared/types/plugin-theme.ts'
import { isRecord } from '#shared/utils/value-guards.ts'

interface PanelMethodRow {
  /** 固定的參數個數；沒寫就不檢查。 */
  args?: number
  /** 只有面板有的方法，由面板自己的控制器處理；其餘交給 broker。 */
  panelOnly?: true
}

/** 面板能呼叫的方法只列在這裡；preload、主程序的檢查與派送都由它推導。 */
export const PLUGIN_PANEL_API = {
  'feed.notify': {}, 'pet.status': {}, 'settings.get': {}, 'net.fetch': {}, 'theme.get': {},
  'usage.list': {}, 'quota.get': {}, 'turns.list': {}, 'skills.list': {}, 'locale.get': {},
  'storage.get': {}, 'storage.set': {}, 'storage.remove': {},
  'log.info': {}, 'log.warn': {}, 'log.error': {},
  'ports.list': { args: 0 },
  'ui.postMessage': { args: 1, panelOnly: true },
  'links.openExternal': { args: 2, panelOnly: true },
  'ports.openInBrowser': { args: 2, panelOnly: true },
  'ports.terminate': { args: 2, panelOnly: true },
} as const satisfies Record<string, PanelMethodRow>
export type PluginPanelApiMethod = keyof typeof PLUGIN_PANEL_API
export type PluginPanelOnlyMethod = { [M in PluginPanelApiMethod]: typeof PLUGIN_PANEL_API[M] extends { panelOnly: true } ? M : never }[PluginPanelApiMethod]

export function pluginPanelMethod(method: unknown): PanelMethodRow | null {
  return typeof method === 'string' && Object.hasOwn(PLUGIN_PANEL_API, method) ? PLUGIN_PANEL_API[method as PluginPanelApiMethod] : null
}

export function isPanelOnlyMethod(method: string): method is PluginPanelOnlyMethod {
  return pluginPanelMethod(method)?.panelOnly === true
}

export type PluginPanelApiErrorCode = PluginErrorCode

export interface PluginPanelApiTransport {
  invoke: (method: PluginPanelApiMethod, args: unknown[]) => Promise<unknown>
  onMessage: (listener: (data: unknown) => void) => () => void
  /** 未驗證，橋接層負責檢查。 */
  onThemeChange?: (listener: (snapshot: unknown) => void) => () => void
  onLocaleChange?: (listener: (locale: unknown) => void) => () => void
  onDataChange?: (listener: (topic: unknown) => void) => () => void
  consumeUserActivation?: () => boolean
}

type Unsubscribe = () => void

export interface PluginPanelPublicApi {
  usage: { list: (query: unknown) => Promise<unknown>; onChange: (callback: () => void) => Unsubscribe }
  quota: { get: () => Promise<unknown>; onChange: (callback: () => void) => Unsubscribe }
  turns: { list: (cursor?: unknown) => Promise<unknown>; onChange: (callback: () => void) => Unsubscribe }
  skills: { list: () => Promise<unknown> }
  locale: { get: () => Promise<unknown>; onDidChange: (callback: (locale: AppLocale) => void) => Unsubscribe }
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

function unwrapResponse(response: unknown): unknown {
  if (!isRecord(response) || typeof response.ok !== 'boolean') throw new CodedError('invalid_request')
  if (response.ok) return response.value
  const code = isPluginErrorCode(response.error) ? response.error : 'invalid_request'
  throw new CodedError(code)
}

export function createPluginPanelPublicApi(transport: PluginPanelApiTransport): PluginPanelPublicApi {
  const invoke = async (method: PluginPanelApiMethod, args: unknown[]): Promise<unknown> => {
    if (!pluginPanelMethod(method)) throw new CodedError('not_permitted')
    try { return unwrapResponse(await transport.invoke(method, args)) } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && isPluginErrorCode(error.code)) throw error
      throw new CodedError('disabled')
    }
  }
  // 沒有權限時主程序不會送通知，回呼就不會被呼叫。
  const onDataChange = (topic: PluginDataTopic) => (callback: () => void) => {
    if (typeof callback !== 'function') throw new CodedError('invalid_request')
    return transport.onDataChange?.(changed => {
      if (changed !== topic) return
      try { callback() } catch {}
    }) ?? (() => {})
  }
  return Object.freeze({
    usage: Object.freeze({ list: (query: unknown) => invoke('usage.list', [query]), onChange: onDataChange('usage') }),
    quota: Object.freeze({ get: () => invoke('quota.get', []), onChange: onDataChange('quota') }),
    turns: Object.freeze({
      list: (cursor?: unknown) => invoke('turns.list', cursor === undefined ? [] : [cursor]),
      onChange: onDataChange('turns'),
    }),
    skills: Object.freeze({ list: () => invoke('skills.list', []) }),
    locale: Object.freeze({
      get: () => invoke('locale.get', []),
      onDidChange: (callback: (locale: AppLocale) => void) => {
        if (typeof callback !== 'function') throw new CodedError('invalid_request')
        return transport.onLocaleChange?.(value => {
          if (!isAppLocale(value)) return
          try { callback(value) } catch {}
        }) ?? (() => {})
      },
    }),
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
        if (typeof callback !== 'function') throw new CodedError('invalid_request')
        return transport.onMessage(data => {
          try { callback(data) } catch {}
        })
      },
    }),
    theme: Object.freeze({
      get: async () => {
        const value = await invoke('theme.get', [])
        if (!isPluginThemeSnapshot(value)) throw new CodedError('invalid_request')
        return clonePluginThemeSnapshot(value)
      },
      onDidChange: (callback: (snapshot: PluginThemeSnapshot) => void) => {
        if (typeof callback !== 'function') throw new CodedError('invalid_request')
        if (!transport.onThemeChange) return () => {}
        return transport.onThemeChange(value => {
          if (!isPluginThemeSnapshot(value)) return
          try { callback(clonePluginThemeSnapshot(value)) } catch {}
        })
      },
    }),
  })
}
