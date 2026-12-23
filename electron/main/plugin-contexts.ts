import { coversHost } from '#shared/utils/plugin-hosts.ts'
import { PLUGIN_DATA_TOPICS } from '#shared/types/plugin-data.ts'
import type { PluginLocalizedText, PluginManifest, PluginPanelPlugin, PluginPanelResult, PluginPanelSnapshot } from '#shared/types/plugin.ts'
import { createPluginSkinPetId } from '#shared/utils/pet-id.ts'
import type { PluginBrokerContext } from '../plugin-broker.ts'
import { effectivePluginGrantedHosts } from '../plugin-host-grants.ts'
import { selectEnabledPluginDescriptors } from '../plugin-host-selection.ts'
import type { PluginHostDescriptor } from '../plugin-host-window.ts'
import { parsePluginManifest } from '../plugin-manifest.ts'
import { pluginPanelErrorCode } from '../plugin-panel-validation.ts'
import type { PluginPreferencesStore } from '../plugin-preferences.ts'
import { isReadableEntry, type PluginInventoryItem, type PluginRegistry, type PluginRegistryEntry } from '../plugin-registry.ts'
import { effectivePluginScheduleMinimum } from '../plugin-schedule.ts'
import type { PluginTrayCommandItem } from '../plugin-tray.ts'
import { readRegularFileWithin } from '../regular-file.ts'

const MANIFEST_MAX_BYTES = 256 * 1024
const MAX_PENDING_SKIN_FALLBACKS = 250

export type PluginContext = PluginBrokerContext & {
  muted: boolean
  rateLimitPer10Min: number
  targetPetId: string | null
  grantedHosts: string[]
}
export type PluginPreferences = ReturnType<PluginPreferencesStore['get']>

export interface PluginSkinFallbackInfo {
  pluginId: string
  pluginName: PluginLocalizedText
  skinName: PluginLocalizedText
}
type PluginSkinRecord = PluginSkinFallbackInfo & { spritesheet: string; revision: string }

interface SourceStores {
  registry: Pick<PluginRegistry, 'read'>
  preferences: Pick<PluginPreferencesStore, 'get' | 'getPlugin'>
}

export interface PluginContextsDeps {
  /** 插件服務啟動前與結束後都是 null。 */
  stores(): SourceStores | null
  codeRoot(entry: PluginRegistryEntry): string
  dndEnabled(): boolean
  isDevelopment(pluginId: string): boolean
  reportLimit(pluginId: string, source: 'plugin.limit' | 'plugin.tray'): void
}

export interface PluginSkinChanges {
  /** 使用中的外觀消失時，畫面要換回預設寵物。 */
  removedPetIds: string[]
  catalogChanged: boolean
}

/** 已安裝插件＋使用者偏好 → 每個插件目前的執行條件。所有「插件能不能做某事」都從這裡查。 */
export interface PluginContexts {
  get(pluginId: string): PluginContext | null
  all(): ReadonlyMap<string, PluginContext>
  preferences(): PluginPreferences | null
  /** 回傳這次重新整理後外觀的變化。 */
  refresh(): Promise<PluginSkinChanges>
  root(pluginId: string): string | null
  revision(pluginId: string): string | undefined
  hostDescriptors(): PluginHostDescriptor[]
  trayCommands(): PluginTrayCommandItem[]
  reportTrayOverflow(pluginIds: readonly string[]): void
  skinPetIds(): Set<string>
  /** 取走這些寵物待通知的外觀消失紀錄；每筆只回傳一次。 */
  takeSkinFallbacks(petIds: readonly string[]): PluginSkinFallbackInfo[]
  /** 啟用順序決定名額不足時誰先執行；重新啟用會排到最後。 */
  markEnabled(pluginId: string): void
  markDisabled(pluginId: string): void
  /** 移除成功後立刻呼叫：這次安裝不再有執行條件，不必等下一次重新整理。 */
  retire(pluginId: string): void
  isLinkHostAllowed(pluginId: string, host: string): boolean
  panelSnapshot(): Promise<PluginPanelResult<PluginPanelSnapshot>>
  clear(): void
}

function isActive(context: PluginContext | null | undefined): context is PluginContext {
  return Boolean(context?.pluginsEnabled && context.enabled)
}

/** 同一個插件的同一種問題只回報一次，問題消失後才重新計算。 */
function createOnceReporter(report: (pluginId: string) => void): (pluginIds: readonly string[]) => void {
  const reported = new Set<string>()
  return pluginIds => {
    if (pluginIds.length === 0) reported.clear()
    for (const pluginId of pluginIds) {
      if (reported.has(pluginId)) continue
      reported.add(pluginId)
      report(pluginId)
    }
  }
}

export function revisionOf(entry: PluginRegistryEntry): string {
  return `${entry.currentVersion}:${entry.installedAt}`
}

function sameText(left: PluginLocalizedText, right: PluginLocalizedText): boolean {
  return left['zh-TW'] === right['zh-TW'] && left['en-US'] === right['en-US']
}

function sameSkin(left: PluginSkinRecord, right: PluginSkinRecord | undefined): boolean {
  return right !== undefined && left.spritesheet === right.spritesheet && left.revision === right.revision
    && sameText(left.pluginName, right.pluginName) && sameText(left.skinName, right.skinName)
}

export function createPluginContexts(deps: PluginContextsDeps): PluginContexts {
  let contexts = new Map<string, PluginContext>()
  let preferences: PluginPreferences | null = null
  let inventory: readonly PluginInventoryItem[] = []
  // 安裝後的 manifest 不會變，所以同一次安裝讀過一次就一直有效。
  let manifests: ReadonlyMap<string, { revision: string; manifest: PluginManifest }> = new Map()
  let refreshTail: Promise<unknown> = Promise.resolve()
  let enableOrder: readonly string[] = []
  let selectedHosts: PluginHostDescriptor[] = []
  // 上次重新整理的結果；事後重算會讀到新的安裝，看不出外觀更新過。
  let skins: ReadonlyMap<string, PluginSkinRecord> = new Map()
  const pendingSkinFallbacks = new Map<string, PluginSkinFallbackInfo>()
  const reportTooManyEnabled = createOnceReporter(pluginId => deps.reportLimit(pluginId, 'plugin.limit'))
  const reportTrayOverflow = createOnceReporter(pluginId => deps.reportLimit(pluginId, 'plugin.tray'))

  // 清單讀不到就沿用上一份。
  function items(): readonly PluginInventoryItem[] {
    inventory = deps.stores()?.registry.read() ?? inventory
    return inventory
  }

  function entries(): PluginRegistryEntry[] {
    return items().filter(isReadableEntry)
  }

  function markDisabled(pluginId: string): void {
    enableOrder = enableOrder.filter(id => id !== pluginId)
  }

  function markEnabled(pluginId: string): void {
    markDisabled(pluginId)
    enableOrder = [...enableOrder, pluginId]
  }

  async function readManifest(entry: PluginRegistryEntry): Promise<PluginManifest | null> {
    const source = await readRegularFileWithin(deps.codeRoot(entry), 'plugin.json', MANIFEST_MAX_BYTES)
    if (!source) return null
    try {
      const parsed = parsePluginManifest(JSON.parse(source.toString('utf8')) as unknown)
      return parsed.ok && parsed.manifest.id === entry.id ? parsed.manifest : null
    } catch {
      return null
    }
  }

  /** `unresolved` 是已啟用、但這次讀不到紀錄或 manifest 的插件：無從得知它還提供哪些外觀，所以維持上一份。 */
  function skinRecords(unresolved: ReadonlySet<string>): Map<string, PluginSkinRecord> {
    const records = new Map<string, PluginSkinRecord>()
    if (!preferences?.pluginsEnabled) return records
    for (const [petId, record] of skins) {
      if (unresolved.has(record.pluginId)) records.set(petId, record)
    }
    const revisions = new Map(entries().map(entry => [entry.id, revisionOf(entry)] as const))
    for (const [pluginId, context] of contexts) {
      if (!context.enabled) continue
      for (const skin of context.manifest.contributes.skins ?? []) {
        const petId = createPluginSkinPetId(pluginId, skin.id)
        if (!petId) continue
        records.set(petId, {
          pluginId,
          pluginName: { ...context.manifest.name },
          skinName: { ...skin.displayName },
          spritesheet: skin.spritesheet,
          revision: revisions.get(pluginId) ?? '',
        })
      }
    }
    return records
  }

  function trackSkinChanges(unresolved: ReadonlySet<string>): PluginSkinChanges {
    const previous = skins
    const next = skinRecords(unresolved)
    skins = next
    const removed = [...previous].filter(([petId]) => !next.has(petId))
    for (const [petId, info] of removed) pendingSkinFallbacks.set(petId, info)
    for (const petId of next.keys()) pendingSkinFallbacks.delete(petId)
    for (const petId of pendingSkinFallbacks.keys()) {
      if (pendingSkinFallbacks.size <= MAX_PENDING_SKIN_FALLBACKS) break
      pendingSkinFallbacks.delete(petId)
    }
    return {
      removedPetIds: removed.map(([petId]) => petId),
      catalogChanged: previous.size !== next.size || [...previous].some(([petId, skin]) => !sameSkin(skin, next.get(petId))),
    }
  }

  async function reload(): Promise<PluginSkinChanges> {
    const read = await Promise.all(entries().map(async entry => {
      const manifest = await readManifest(entry)
      return manifest ? [[entry.id, { revision: revisionOf(entry), manifest }] as const] : []
    }))
    // 以下不再等待，並重讀清單與偏好：讀檔期間完成的移除或安裝不會被較舊的結果蓋掉。
    const known = new Map([...manifests, ...read.flat()])
    let latest = deps.stores() ? preferences : null
    try { latest = deps.stores()?.preferences.get() ?? null } catch {}
    const listed = items()
    const current = listed.filter(isReadableEntry)
    manifests = new Map(current.flatMap(entry => {
      const item = known.get(entry.id)
      return item?.revision === revisionOf(entry) ? [[entry.id, item]] : []
    }))
    const next = new Map<string, PluginContext>()
    const unresolved = new Set(listed.flatMap(item => (!isReadableEntry(item) && latest?.plugins[item.id]?.enabled ? [item.id] : [])))
    for (const entry of current) {
      const preference = latest?.plugins[entry.id]
      if (!latest || !preference || (entry.status !== 'installed' && entry.status !== 'enabled')) continue
      const manifest = manifests.get(entry.id)?.manifest
      if (!manifest) {
        if (preference.enabled) unresolved.add(entry.id)
        continue
      }
      next.set(entry.id, {
        manifest,
        enabled: preference.enabled,
        pluginsEnabled: latest.pluginsEnabled,
        // 勿擾會自行到期，不能存成重新整理當下的值。
        get dndEnabled() { return deps.dndEnabled() },
        storageBytesPerPlugin: latest.resources.storageBytesPerPlugin,
        netLimits: {
          maxResponseBytes: latest.resources.netMaxResponseBytes,
          timeoutMs: latest.resources.netTimeoutSeconds * 1_000,
          requestsPerMinute: latest.resources.netRequestsPerMinute,
        },
        muted: preference.muted,
        rateLimitPer10Min: preference.rateLimitPer10Min,
        targetPetId: preference.targetPetId,
        grantedHosts: effectivePluginGrantedHosts(manifest, preference.grantedHosts),
      })
    }
    preferences = latest
    contexts = next
    selectHosts()
    return trackSkinChanges(unresolved)
  }

  // 排隊執行：後開始的一定讀到較新的偏好，不會被較早開始、較晚讀完的結果蓋掉。
  function refresh(): Promise<PluginSkinChanges> {
    const result = refreshTail.then(reload)
    refreshTail = result.catch(() => undefined)
    return result
  }

  function installedEntry(pluginId: string) {
    return entries().find(entry => entry.id === pluginId)
  }

  function root(pluginId: string): string | null {
    if (!isActive(contexts.get(pluginId))) return null
    const entry = installedEntry(pluginId)
    if (!entry || (entry.status !== 'installed' && entry.status !== 'enabled')) return null
    return deps.codeRoot(entry)
  }

  function revision(pluginId: string): string | undefined {
    const entry = installedEntry(pluginId)
    return entry ? revisionOf(entry) : undefined
  }

  // 只在重新整理時計算，查詢不會改動啟用順序，也不會回報。
  function selectHosts(): void {
    selectedHosts = []
    if (!preferences?.pluginsEnabled) return
    const { resources } = preferences
    const candidates: PluginHostDescriptor[] = []
    for (const [id, { enabled, manifest }] of contexts) {
      if (!enabled || typeof manifest.entry !== 'string') continue
      if (!enableOrder.includes(id)) markEnabled(id)
      const pluginRevision = revision(id)
      candidates.push({
        id,
        entry: manifest.entry,
        commandIds: (manifest.contributes.commands ?? []).map(command => command.id),
        scheduleEnabled: manifest.permissions.schedule !== undefined,
        scheduleMinIntervalSec: effectivePluginScheduleMinimum(
          manifest.permissions.schedule?.minIntervalSec ?? resources.scheduleMinIntervalSeconds,
          resources.scheduleMinIntervalSeconds,
        ),
        agentStatusEnabled: manifest.permissions.agentStatus === true,
        dataTopics: PLUGIN_DATA_TOPICS.filter(topic => manifest.permissions[topic] === true),
        ...(pluginRevision ? { revision: pluginRevision } : {}),
      })
    }
    candidates.sort((left, right) => enableOrder.indexOf(left.id) - enableOrder.indexOf(right.id))
    const { selected, skipped } = selectEnabledPluginDescriptors(candidates, resources.maxEnabledPlugins)
    reportTooManyEnabled(skipped.map(plugin => plugin.id))
    selectedHosts = selected
  }

  const hostDescriptors = () => selectedHosts

  function trayCommands(): PluginTrayCommandItem[] {
    const commands: PluginTrayCommandItem[] = []
    for (const { id: pluginId } of hostDescriptors()) {
      const manifest = contexts.get(pluginId)?.manifest
      const byId = new Map((manifest?.contributes.commands ?? []).map(command => [command.id, command] as const))
      for (const commandId of manifest?.contributes.tray?.commands ?? []) {
        const command = byId.get(commandId)
        if (manifest && command) commands.push({ pluginId, pluginName: manifest.name, commandId, title: command.title })
      }
    }
    return commands
  }

  function isLinkHostAllowed(pluginId: string, host: string): boolean {
    return contexts.get(pluginId)?.grantedHosts.some(allowed => coversHost(allowed.toLowerCase(), host)) ?? false
  }

  function retire(pluginId: string): void {
    // 清單讀不到時會沿用 inventory，留著就等於讓舊安裝復活。
    inventory = inventory.filter(item => item.id !== pluginId)
    contexts = new Map([...contexts].filter(([id]) => id !== pluginId))
  }

  function takeSkinFallbacks(petIds: readonly string[]): PluginSkinFallbackInfo[] {
    const taken: PluginSkinFallbackInfo[] = []
    for (const petId of new Set(petIds)) {
      const info = pendingSkinFallbacks.get(petId)
      if (!info) continue
      pendingSkinFallbacks.delete(petId)
      taken.push(info)
    }
    return taken
  }

  async function panelSnapshot(): Promise<PluginPanelResult<PluginPanelSnapshot>> {
    const stores = deps.stores()
    if (!stores) return { ok: false, error: 'plugin_service_unavailable' }
    try {
      const current = stores.preferences.get()
      const plugins: PluginPanelPlugin[] = await Promise.all(items().map(async item => {
        const base = {
          id: item.id,
          development: deps.isDevelopment(item.id),
          preference: current.plugins[item.id] ?? stores.preferences.getPlugin(item.id),
        }
        if (!isReadableEntry(item)) {
          return { ...base, currentVersion: '', status: item.status, installedAt: 0, grantedPermissions: {}, manifest: null }
        }
        return {
          ...base,
          currentVersion: item.currentVersion,
          status: item.status,
          installedAt: item.installedAt,
          grantedPermissions: item.grantedPermissions,
          signatureStatus: item.signatureStatus,
          ...(item.signatureFingerprint ? { signatureFingerprint: item.signatureFingerprint } : {}),
          manifest: await readManifest(item),
        }
      }))
      return { ok: true, value: { preferences: current, plugins } }
    } catch (error) {
      return { ok: false, error: pluginPanelErrorCode(error) }
    }
  }

  return {
    get: pluginId => contexts.get(pluginId) ?? null,
    all: () => contexts,
    preferences: () => preferences,
    refresh,
    root,
    revision,
    hostDescriptors,
    trayCommands,
    reportTrayOverflow,
    skinPetIds: () => new Set(skins.keys()),
    takeSkinFallbacks,
    markEnabled,
    markDisabled,
    retire,
    isLinkHostAllowed,
    panelSnapshot,
    clear: () => {
      contexts = new Map()
      preferences = null
      inventory = []
      manifests = new Map()
      selectedHosts = []
      skins = new Map()
    },
  }
}
