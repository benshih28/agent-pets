import { DailyCheckSchedule, type DailyCheckResult } from './daily-check-schedule.ts'
import {
  comparePluginSemver,
  selectLatestCompatiblePluginVersion,
} from './plugin-catalog.ts'
import { trustedKeyOf } from './plugin-registry.ts'
import type { PluginCatalogDocument, PluginCatalogPanelItem } from '#shared/types/plugin-catalog.ts'

export interface InstalledPluginUpdateState {
  id: string
  currentVersion: string
  grantedPermissions: unknown
  signatureStatus?: 'unsigned' | 'valid' | 'unverified'
  signatureFingerprint?: string
  trustedKeyFingerprint?: string
}

export function buildPluginCatalogPanelItems(
  catalog: PluginCatalogDocument,
  installedPlugins: InstalledPluginUpdateState[],
  appVersion?: string,
): PluginCatalogPanelItem[] {
  const installed = new Map(installedPlugins.map(plugin => [plugin.id, plugin] as const))
  const items: PluginCatalogPanelItem[] = []
  for (const plugin of catalog.plugins) {
    const latestVersion = selectLatestCompatiblePluginVersion(plugin, '1', appVersion)
    if (!latestVersion) {
      const blocked = selectLatestCompatiblePluginVersion(plugin, '1')
      const required = blocked ? lowestRequiredAppVersion(plugin.versions) : null
      if (blocked && required) {
        items.push({
          plugin,
          latestVersion: blocked,
          installedVersion: installed.get(plugin.id)?.currentVersion ?? null,
          updateAvailable: false,
          catalogOlder: false,
          signingKeyChange: 'unknown',
          requiresAppVersion: required,
        })
      }
      continue
    }
    const installedPlugin = installed.get(plugin.id)
    const installedVersion = installedPlugin?.currentVersion ?? null
    const comparison = installedVersion === null ? null : comparePluginSemver(latestVersion.version, installedVersion)
    const updateAvailable = comparison !== null && comparison > 0
    const catalogOlder = comparison !== null && comparison < 0
    const trustedFingerprint = trustedKeyOf(installedPlugin)
    const signingKeyChange = updateAvailable && trustedFingerprint && plugin.publicKeyFingerprint
      ? trustedFingerprint === plugin.publicKeyFingerprint ? 'unchanged' : 'changed'
      : 'unknown'
    items.push({
      plugin,
      latestVersion,
      installedVersion,
      updateAvailable,
      catalogOlder,
      signingKeyChange,
    })
  }
  return items
}

function lowestRequiredAppVersion(versions: PluginCatalogDocument['plugins'][number]['versions']): string | null {
  let lowest: string | null = null
  for (const version of versions) {
    if (version.apiVersion !== '1' || !version.minAppVersion) continue
    if (lowest === null || (comparePluginSemver(version.minAppVersion, lowest) ?? 1) < 0) lowest = version.minAppVersion
  }
  return lowest
}

export interface PluginCatalogAutoCheckDependencies {
  isEnabled: () => boolean
  getLastCheckedDay: () => string | null
  setLastCheckedDay: (day: string) => void
  check: () => Promise<number>
  notify: (updateCount: number) => void
  now?: () => number
}

export type PluginCatalogAutoCheckResult = DailyCheckResult

export class PluginCatalogAutoCheckSchedule extends DailyCheckSchedule<number> {
  constructor(dependencies: PluginCatalogAutoCheckDependencies) {
    super({
      ...dependencies,
      isValidResult: count => Number.isSafeInteger(count) && count >= 0 && count <= 500,
    })
  }
}
