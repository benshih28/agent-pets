import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { strToU8, zipSync, type ZipOptions } from 'fflate'
import type { PluginInstancePreferences, PluginManifest, PluginPreferences } from '#shared/types/plugin.ts'
import { DEFAULT_PLUGIN_PREFERENCES } from '../../electron/plugin-preferences.ts'
import type { PluginRegistryEntry } from '../../electron/plugin-registry.ts'

export const PLUGIN_VERSION = '1.0.0'

/** 記憶體裡的最小清單；要測的欄位由呼叫端覆寫。 */
export function testManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: 'sample',
    name: { 'zh-TW': '測試', 'en-US': 'Test' },
    version: PLUGIN_VERSION,
    apiVersion: '1',
    author: 'Test',
    permissions: {},
    contributes: {},
    ...overrides,
  }
}

/** 打包成插件壓縮檔。`manifest` 不限型別，才能放故意不合法的清單。 */
export function pluginArchive(manifest: unknown, files: Record<string, string | Uint8Array> = {}, options: ZipOptions = {}): Uint8Array {
  const entries = Object.entries(files).map(([name, data]) => [name, typeof data === 'string' ? strToU8(data) : data] as const)
  return zipSync({ 'plugin.json': strToU8(JSON.stringify(manifest)), ...Object.fromEntries(entries) }, options)
}

/** 把最小的合法清單寫到 `<root>/<id>/<version>/plugin.json`。 */
export function writePlugin(root: string, id: string, overrides: Record<string, unknown> = {}): void {
  const directory = join(root, id, PLUGIN_VERSION)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'plugin.json'), JSON.stringify({
    id,
    name: { 'zh-TW': id, 'en-US': id },
    version: PLUGIN_VERSION,
    apiVersion: '1',
    author: 'Test',
    entry: 'main.js',
    icon: 'icon.png',
    permissions: {},
    contributes: {},
    ...overrides,
  }))
}

export function registryEntry(id: string, overrides: Partial<PluginRegistryEntry> = {}): PluginRegistryEntry {
  return { id, currentVersion: PLUGIN_VERSION, status: 'installed', installedAt: 1, grantedPermissions: [], ...overrides }
}

export function pluginPreference(overrides: Partial<PluginInstancePreferences> = {}): PluginInstancePreferences {
  return { enabled: true, muted: false, rateLimitPer10Min: 5, targetPetId: null, grantedHosts: [], ...overrides }
}

export function pluginPreferences(plugins: Record<string, PluginInstancePreferences>, overrides: Partial<PluginPreferences> = {}): PluginPreferences {
  return { ...DEFAULT_PLUGIN_PREFERENCES, pluginsEnabled: true, ...overrides, plugins }
}
