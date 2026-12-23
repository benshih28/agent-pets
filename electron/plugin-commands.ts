import { enabledContext } from './plugin-active-context.ts'
import { readClock } from './read-clock.ts'
import type { PluginErrorCode } from '#shared/types/plugin-errors.ts'
import { isPluginId, isPluginCommandId } from '#shared/types/id-patterns.ts'

export interface PluginCommandContext {
  enabled: boolean
  pluginsEnabled: boolean
  commandIds: readonly string[]
}

export type PluginCommandResult = { ok: true; value: { accepted: true } } | { ok: false; error: PluginErrorCode }

export interface PluginCommandControllerOptions {
  getContext: (pluginId: string) => PluginCommandContext | null
  dispatch: (pluginId: string, commandId: string) => boolean
  now?: () => number
}

const COMMAND_RATE_LIMIT_MS = 1_000

export class PluginCommandController {
  private readonly getContext: PluginCommandControllerOptions['getContext']
  private readonly dispatch: PluginCommandControllerOptions['dispatch']
  private readonly now: () => number
  private readonly lastDispatchAt = new Map<string, number>()

  constructor(options: PluginCommandControllerOptions) {
    this.getContext = options.getContext
    this.dispatch = options.dispatch
    this.now = options.now ?? Date.now
  }

  invoke(pluginId: unknown, commandId: unknown): PluginCommandResult {
    if (!isPluginId(pluginId)
      || !isPluginCommandId(commandId)) {
      return { ok: false, error: 'invalid_request' }
    }
    const context = enabledContext(this.getContext, pluginId)
    if (!context) return { ok: false, error: 'disabled' }
    if (!context.commandIds.includes(commandId)) return { ok: false, error: 'not_permitted' }
    const now = readClock(this.now)
    if (now === null) return { ok: false, error: 'disabled' }
    const key = `${pluginId}:${commandId}`
    const previous = this.lastDispatchAt.get(key)
    if (previous !== undefined && now - previous < COMMAND_RATE_LIMIT_MS) return { ok: false, error: 'rate_limited' }
    this.lastDispatchAt.set(key, now)
    let dispatched = false
    try { dispatched = this.dispatch(pluginId, commandId) } catch {}
    return dispatched ? { ok: true, value: { accepted: true } } : { ok: false, error: 'host_unavailable' }
  }

  clearPlugin(pluginId: string): void {
    for (const key of this.lastDispatchAt.keys()) if (key.startsWith(`${pluginId}:`)) this.lastDispatchAt.delete(key)
  }
}
