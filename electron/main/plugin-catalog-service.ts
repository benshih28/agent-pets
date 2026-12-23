import { e2eFixtures } from '../e2e-fixtures.ts'
import {
  catalogFingerprintMatches, createPluginCatalogGateway, isPluginCatalogUrl, selectLatestCompatiblePluginVersion,
  PLUGIN_CATALOG_ALLOWED_HOSTS, PLUGIN_CATALOG_MAX_PACKAGE_BYTES,
} from '../plugin-catalog.ts'
import { buildPluginCatalogPanelItems, PluginCatalogAutoCheckSchedule } from '../plugin-catalog-updates.ts'
import { isRecord } from '#shared/utils/value-guards.ts'
import type { PluginCatalogDocument, PluginCatalogPanelItem } from '#shared/types/plugin-catalog.ts'
import type { PluginInstallPlan, PluginPanelResult } from '#shared/types/plugin.ts'
import type { PluginNetworkClient } from '../plugin-net.ts'
import type { PluginPreferencesStore } from '../plugin-preferences.ts'
import type { TranslationKey, TranslationParams } from '#shared/i18n.ts'
import type { PluginSuite } from './plugin-suite.ts'

export interface PluginCatalogServiceDeps {
  plugins(): Pick<PluginSuite, 'network' | 'registry' | 'preferences' | 'feed'> | null
  appVersion(): string
  translate(key: TranslationKey, params?: TranslationParams): string
}

export interface PluginCatalogService {
  list(): Promise<PluginPanelResult<PluginCatalogPanelItem[]>>
  /** 下載並檢查目錄上的最新版本；通過的計畫留在 registry 等使用者確認。 */
  planInstall(pluginId: string, version: string): Promise<PluginPanelResult<PluginInstallPlan>>
  /** 目前設定的目錄裡有沒有這個插件。 */
  isListed(pluginId: string): boolean
  checkUpdates(): Promise<number>
  /** 排程尚未建立時不做事。 */
  checkIfDue(): void
  initializeAutoCheck(): void
  dispose(): void
}

export function decodeCatalogBase64(value: unknown): Uint8Array {
  if (typeof value !== 'string' || value.length === 0 || value.length > 36_000_000
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('Invalid catalog base64')
  }
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) throw new Error('Invalid catalog base64')
  return bytes
}

function isAutoCheckEnabled(preferences: ReturnType<PluginPreferencesStore['get']>): boolean {
  return preferences.onlineCatalogEnabled && preferences.dailyUpdateCheck && isPluginCatalogUrl(preferences.catalogUrl)
}

function catalogFixture(): Record<string, unknown> | null {
  const e2e = e2eFixtures<{ catalogFixture: unknown }>()
  if (!e2e) return null
  if (!isRecord(e2e.catalogFixture)) throw new Error('Catalog fixture unavailable')
  return e2e.catalogFixture
}

export function createCatalogNetworkGateway(network: () => PluginNetworkClient | undefined): ReturnType<typeof createPluginCatalogGateway> {
  async function download(url: string, maxResponseBytes: number, subject: 'Catalog' | 'Package') {
    const client = network()
    if (!client) throw new Error('Plugin network unavailable')
    const result = await client.fetch('agent-pets-catalog', url, undefined,
      PLUGIN_CATALOG_ALLOWED_HOSTS, { maxResponseBytes, timeoutMs: 15_000, requestsPerMinute: 10 })
    if (!result.ok) throw Object.assign(new Error(`${subject} unavailable`), { code: result.error })
    const { status, body, isBase64Encoded } = result.value
    if (status === 404 && subject === 'Catalog') throw Object.assign(new Error('Catalog not found'), { code: 'catalog_not_found' })
    if (status < 200 || status >= 300) throw new Error(`${subject} unavailable`)
    return isBase64Encoded ? decodeCatalogBase64(body) : Buffer.from(body, 'utf8')
  }

  return createPluginCatalogGateway({
    fetchRegistry: async (url, maxBytes) => {
      const fixture = catalogFixture()
      if (!fixture) return Buffer.from(await download(url, maxBytes, 'Catalog')).toString('utf8')
      if (fixture.registry === undefined) throw new Error('Catalog fixture unavailable')
      return fixture.registry
    },
    downloadArchive: async (url, maxBytes) => {
      const fixture = catalogFixture()
      if (!fixture) return download(url, Math.min(maxBytes, PLUGIN_CATALOG_MAX_PACKAGE_BYTES), 'Package')
      const downloads = isRecord(fixture.downloads) ? fixture.downloads : {}
      if (!Object.hasOwn(downloads, url)) throw new Error('Catalog fixture download unavailable')
      return decodeCatalogBase64(downloads[url])
    },
  })
}

export function createPluginCatalogService(deps: PluginCatalogServiceDeps): PluginCatalogService {
  let schedule: PluginCatalogAutoCheckSchedule | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let cache: { url: string; document: PluginCatalogDocument } | null = null

  const gateway = () => createCatalogNetworkGateway(() => deps.plugins()?.network)

  /** 使用者操作共用的前置條件：服務在、目錄開著、網址合法。 */
  function openCatalog() {
    const plugins = deps.plugins()
    if (!plugins) return { ok: false as const, error: 'plugin_service_unavailable' as const }
    let preferences: ReturnType<PluginPreferencesStore['get']>
    try { preferences = plugins.preferences.get() } catch { return { ok: false as const, error: 'preferences_unsafe' as const } }
    if (!preferences.onlineCatalogEnabled) return { ok: false as const, error: 'catalog_disabled' as const }
    if (!isPluginCatalogUrl(preferences.catalogUrl)) return { ok: false as const, error: 'catalog_url_invalid' as const }
    return { ok: true as const, registry: plugins.registry, url: preferences.catalogUrl }
  }

  function items(document: PluginCatalogDocument, registry: PluginSuite['registry']): PluginCatalogPanelItem[] {
    return buildPluginCatalogPanelItems(document, registry.list(), deps.appVersion())
  }

  const list: PluginCatalogService['list'] = async () => {
    const open = openCatalog()
    if (!open.ok) return open
    const loaded = await gateway().load(open.url)
    if (!loaded.ok) return { ok: false, error: loaded.error }
    cache = { url: open.url, document: loaded.value }
    return { ok: true, value: items(loaded.value, open.registry) }
  }

  const planInstall: PluginCatalogService['planInstall'] = async (pluginId, version) => {
    const open = openCatalog()
    if (!open.ok) return open
    if (cache?.url !== open.url) return { ok: false, error: 'catalog_unavailable' }
    const plugin = cache.document.plugins.find(item => item.id === pluginId)
    const latest = plugin && selectLatestCompatiblePluginVersion(plugin, '1', deps.appVersion())
    if (!plugin || !latest || latest.version !== version) return { ok: false, error: 'plugin_not_in_catalog' }
    const downloaded = await gateway().download(latest)
    if (!downloaded.ok) return { ok: false, error: downloaded.error }
    const planned = open.registry.planInstall(downloaded.value)
    if (!planned.ok) return { ok: false, error: planned.error }
    const plan = planned.value
    const rejected = plan.kind === 'incompatible' || plan.pluginId !== plugin.id || plan.version !== latest.version
      ? 'catalog_invalid' as const
      : !catalogFingerprintMatches(plugin.publicKeyFingerprint, plan.signatureFingerprint)
        || (plugin.publicKeyFingerprint !== undefined && plan.signatureStatus !== 'valid')
        ? 'signature_mismatch' as const : null
    if (rejected) {
      open.registry.discardPlan(plan.token)
      return { ok: false, error: rejected }
    }
    return { ok: true, value: { ...plan, source: 'catalog' } }
  }

  // 快取只在仍是目前啟用中的目錄時有效，設定改變不需要另外通知。
  function isListed(pluginId: string): boolean {
    const preferences = deps.plugins()?.preferences.get()
    return Boolean(preferences?.onlineCatalogEnabled && cache?.url === preferences.catalogUrl
      && cache.document.plugins.some(plugin => plugin.id === pluginId))
  }

  async function checkUpdates(): Promise<number> {
    const plugins = deps.plugins()
    if (!plugins) throw new Error('Plugin catalog services unavailable')
    const preferences = plugins.preferences.get()
    if (!isAutoCheckEnabled(preferences)) throw new Error('Plugin catalog auto-check disabled')
    const result = await gateway().load(preferences.catalogUrl)
    if (!result.ok) throw new Error('Plugin catalog check failed')
    return items(result.value, plugins.registry).filter(item => item.updateAvailable).length
  }

  function initializeAutoCheck(): void {
    if (!deps.plugins() || schedule) return
    const created = new PluginCatalogAutoCheckSchedule({
      isEnabled: () => {
        try {
          const preferences = deps.plugins()?.preferences.get()
          return preferences !== undefined && isAutoCheckEnabled(preferences)
        } catch { return false }
      },
      getLastCheckedDay: () => deps.plugins()?.preferences.getLastCatalogAutoCheckDay() ?? null,
      setLastCheckedDay: day => {
        const plugins = deps.plugins()
        if (!plugins) throw new Error('Plugin preferences unavailable')
        plugins.preferences.setLastCatalogAutoCheckDay(day)
      },
      check: checkUpdates,
      notify: updateCount => {
        deps.plugins()?.feed.addSystemNotification(
          'agent-pets-catalog',
          { 'zh-TW': 'Agent Pets', 'en-US': 'Agent Pets' },
          deps.translate('pluginCatalogAutoCheckTitle'),
          updateCount > 0
            ? deps.translate('pluginCatalogAutoCheckFound', { count: String(updateCount) })
            : deps.translate('pluginCatalogAutoCheckNone'),
        )
      },
    })
    schedule = created
    void created.checkIfDue()
    timer = setInterval(() => { void created.checkIfDue() }, 60 * 60 * 1_000)
    timer.unref?.()
  }

  return {
    list,
    planInstall,
    isListed,
    checkUpdates,
    checkIfDue: () => { void schedule?.checkIfDue() },
    initializeAutoCheck,
    dispose: () => {
      if (timer) clearInterval(timer)
      timer = null
    },
  }
}
