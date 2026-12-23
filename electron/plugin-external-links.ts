import { enabledContext } from './plugin-active-context.ts'
import type { PluginErrorCode } from '#shared/types/plugin-errors.ts'
import { validatePluginNetUrl } from './plugin-net.ts'
import { KeyedLimiter } from './keyed-limiter.ts'

export const PLUGIN_EXTERNAL_LINKS_PER_MINUTE = 5
export const PLUGIN_EXTERNAL_LINK_WINDOW_MS = 60_000

export interface PluginExternalLinkContext {
  enabled: boolean
  pluginsEnabled: boolean
  hosts: readonly string[]
}

export interface PluginExternalLinkControllerOptions {
  getContext: (pluginId: string) => PluginExternalLinkContext | null
  openExternal: (url: string) => Promise<void>
  now?: () => number
}

export type PluginExternalLinkResult =
  | { ok: true; value: { opened: true } }
  | { ok: false; error: PluginErrorCode }

export class PluginExternalLinkController {
  private readonly options: PluginExternalLinkControllerOptions
  private readonly opens = new KeyedLimiter(PLUGIN_EXTERNAL_LINK_WINDOW_MS, PLUGIN_EXTERNAL_LINKS_PER_MINUTE)

  constructor(options: PluginExternalLinkControllerOptions) {
    this.options = options
  }

  async open(pluginId: string, rawUrl: unknown, userActivated: unknown): Promise<PluginExternalLinkResult> {
    if (userActivated !== true) return { ok: false, error: 'denied' }
    const context = enabledContext(this.options.getContext, pluginId)
    if (!context) return { ok: false, error: 'disabled' }
    if (context.hosts.length === 0) return { ok: false, error: 'not_permitted' }
    const url = validatePluginNetUrl(rawUrl, context.hosts)
    if (!url) return { ok: false, error: 'host_not_allowed' }

    if (!this.opens.consume(pluginId, this.options.now?.() ?? Date.now())) return { ok: false, error: 'rate_limited' }

    try {
      await this.options.openExternal(url.href)
      return { ok: true, value: { opened: true } }
    } catch {
      return { ok: false, error: 'host_unavailable' }
    }
  }

  clearPlugin(pluginId: string): void {
    this.opens.forget(pluginId)
  }

  clear(): void {
    this.opens.clear()
  }
}
