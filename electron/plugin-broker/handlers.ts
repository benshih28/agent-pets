// 能力 handler 表：每個 RPC 方法一筆，權限與參數檢查都在各自的條目裡。
import { PRESENTATION_REACTIONS, type PresentationReaction } from '#shared/types/presentation.ts'
import type { PluginDataRead } from '#shared/types/plugin-data.ts'
import { clonePluginThemeSnapshot } from '#shared/types/plugin-theme.ts'
import { isValidPetId } from '#shared/utils/pet-id.ts'
import { isRecord } from '#shared/utils/value-guards.ts'
import type { KeyedLimiter } from '../keyed-limiter.ts'
import type { PluginPanelApiMethod, PluginPanelOnlyMethod } from '../plugin-panel-view-bridge.ts'
import type { PluginBrokerRecords } from './records.ts'
import type { PluginStorageStore } from './storage.ts'
import type { PluginBrokerContext, PluginBrokerLogEntry, PluginBrokerOptions, PluginReactionRequest } from './types.ts'


export type BrokerMethodHandler = (pluginId: string, context: PluginBrokerContext, args: unknown[], method: string) => unknown

function normalizeReactionArgs(args: unknown[]): PluginReactionRequest | null {
  if (args.length < 1 || args.length > 2 || !PRESENTATION_REACTIONS.includes(args[0] as PresentationReaction)) return null
  const options = args[1] === undefined ? {} : args[1]
  if (!isRecord(options) || Object.keys(options).some(key => key !== 'petId' && key !== 'ttlMs')) return null
  const ttlMs = options.ttlMs === undefined ? 6_000 : options.ttlMs
  if (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 15_000) return null
  let petId: string | undefined
  if (options.petId !== undefined) {
    if (!isValidPetId(options.petId, 64)) return null
    petId = options.petId
  }
  return {
    reaction: args[0] as PresentationReaction,
    ...(petId ? { petId } : {}),
    ttlMs,
  }
}

// 面板能呼叫、又不是面板自己處理的方法，在這裡都必須有一筆，否則不會通過型別檢查。
type PanelBrokerMethod = Exclude<PluginPanelApiMethod, PluginPanelOnlyMethod>

/** 表的鍵同時是 RPC 的方法白名單。 */
export function createBrokerHandlers(
  deps: PluginBrokerOptions,
  storage: PluginStorageStore,
  records: PluginBrokerRecords,
  dataReads: Readonly<Record<PluginDataRead, KeyedLimiter>>,
): Readonly<Record<string, BrokerMethodHandler>> {
  const log: BrokerMethodHandler = (pluginId, _context, args, method) => {
    if (args.length !== 1 || !Array.isArray(args[0]) || args[0].length > 32) return { ok: false, error: 'invalid_request' }
    const level = method.slice('log.'.length) as PluginBrokerLogEntry['level']
    return records.log(pluginId, level, args[0]) ? { logged: true } : { ok: false, error: 'invalid_request' }
  }
  // 同一個插件的 Worker 與面板共用額度。
  const now = deps.now ?? Date.now
  const data = (topic: PluginDataRead, args: { min: number; max: number }): BrokerMethodHandler => {
    return (pluginId, context, given) => {
      if (context.manifest.permissions[topic] !== true) return { ok: false, error: 'not_permitted' }
      if (given.length < args.min || given.length > args.max) return { ok: false, error: 'invalid_request' }
      if (!deps.onDataRead) return { ok: false, error: 'disabled' }
      if (!dataReads[topic].consume(pluginId, now())) return { ok: false, error: 'rate_limited' }
      return deps.onDataRead(topic, given[0])
    }
  }
  return Object.freeze({
    'usage.list': data('usage', { min: 1, max: 1 }),
    'quota.get': data('quota', { min: 0, max: 0 }),
    'turns.list': data('turns', { min: 0, max: 1 }),
    'skills.list': data('skills', { min: 0, max: 0 }),
    'locale.get': (_pluginId, _context, args) => {
      if (args.length !== 0) return { ok: false, error: 'invalid_request' }
      return deps.onLocaleGet?.() ?? { ok: false, error: 'disabled' }
    },
    'feed.notify': (pluginId, context, args) => {
      if (!context.manifest.contributes.feed || args.length !== 1) return { ok: false, error: 'not_permitted' }
      const result = deps.feed.submit(pluginId, args[0])
      return result.accepted
        ? { itemId: result.itemId, delivery: result.delivery }
        : { ok: false, error: result.error }
    },
    'pet.react': (pluginId, context, args) => {
      if (!context.manifest.contributes.reaction) return { ok: false, error: 'not_permitted' }
      if (context.dndEnabled) return { ok: false, error: 'disabled' }
      const request = normalizeReactionArgs(args)
      if (!request) return { ok: false, error: 'invalid_request' }
      const rate = deps.feed.consumeRateLimit(pluginId)
      if (!rate.allowed) return { ok: false, error: rate.error }
      const result = deps.onReaction(pluginId, request)
      return result.ok ? { accepted: true } : { ok: false, error: result.error ?? 'invalid_request' }
    },
    'pet.status': (pluginId, context, args) => {
      if (!context.manifest.permissions.agentStatus) return { ok: false, error: 'not_permitted' }
      if (args.length !== 0) return { ok: false, error: 'invalid_request' }
      return deps.onAgentStatusGet?.(pluginId) ?? { ok: false, error: 'agent_status_unavailable' }
    },
    'agent.emit': (pluginId, context, args) => {
      if (!context.manifest.contributes.eventSource) return { ok: false, error: 'not_permitted' }
      if (args.length !== 1) return { ok: false, error: 'invalid_request' }
      return deps.onAgentEmit?.(pluginId, args[0]) ?? { ok: false, error: 'disabled' }
    },
    'badge.set': (pluginId, context, args) => {
      if (!context.manifest.contributes.badge) return { ok: false, error: 'not_permitted' }
      if (args.length !== 1) return { ok: false, error: 'invalid_request' }
      return deps.onBadgeSet?.(pluginId, args[0]) ?? { ok: false, error: 'disabled' }
    },
    'net.fetch': (pluginId, context, args) => {
      if (!context.manifest.permissions.network) return { ok: false, error: 'not_permitted' }
      if (args.length < 1 || args.length > 2 || !deps.network || !context.netLimits) {
        return { ok: false, error: !deps.network || !context.netLimits ? 'disabled' : 'invalid_request' }
      }
      return deps.network.fetch(pluginId, args[0], args[1], context.grantedHosts ?? context.manifest.permissions.network.hosts, context.netLimits)
        .then(result => result.ok ? result.value : { ok: false, error: result.error })
    },
    'net.requestHost': (pluginId, context, args) => {
      if (!context.manifest.permissions.network?.userGranted) return { ok: false, error: 'not_permitted' }
      if (args.length !== 2) return { ok: false, error: 'invalid_request' }
      if (!deps.onRequestHost) return { ok: false, error: 'disabled' }
      return deps.onRequestHost(pluginId, args[0], args[1])
    },
    'ports.list': (pluginId, context, args) => {
      if (!context.manifest.permissions.localPorts) return { ok: false, error: 'not_permitted' }
      if (args.length !== 0) return { ok: false, error: 'invalid_request' }
      return deps.onPortsList?.(pluginId) ?? { ok: false, error: 'disabled' }
    },
    'secrets.get': (pluginId, context, args) => {
      const declared = context.manifest.permissions.secrets ?? []
      if (args.length !== 1 || typeof args[0] !== 'string') return { ok: false, error: 'invalid_request' }
      if (!declared.includes(args[0])) return { ok: false, error: 'not_permitted' }
      return deps.onSecretGet?.(pluginId, args[0]) ?? { ok: false, error: 'secret_unavailable' }
    },
    'settings.get': (pluginId, context, args) => {
      if (args.length !== 0) return { ok: false, error: 'invalid_request' }
      if (!context.manifest.contributes.settings) return { ok: false, error: 'not_permitted' }
      return deps.onSettingsGet?.(pluginId) ?? { ok: false, error: 'disabled' }
    },
    // 不含任何插件 id、圖片或路徑，所以不需要權限。
    'theme.get': (_pluginId, _context, args) => {
      if (args.length !== 0) return { ok: false, error: 'invalid_request' }
      const snapshot = deps.onThemeGet?.()
      return snapshot ? clonePluginThemeSnapshot(snapshot) : { ok: false, error: 'disabled' }
    },
    'storage.get': (pluginId, context, args, method) => storage.handle(pluginId, context, method, args),
    'storage.set': (pluginId, context, args, method) => storage.handle(pluginId, context, method, args),
    'storage.remove': (pluginId, context, args, method) => storage.handle(pluginId, context, method, args),
    'log.info': log,
    'log.warn': log,
    'log.error': log,
  } satisfies Record<PanelBrokerMethod, BrokerMethodHandler> & Record<string, BrokerMethodHandler>)
}
