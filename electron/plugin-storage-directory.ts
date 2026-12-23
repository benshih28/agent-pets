import type { PluginManifest } from '#shared/types/plugin.ts'

export const PLUGIN_DATA_DIRECTORY = 'data'
export const PLUGIN_LOCAL_PORTS_DATA_DIRECTORY = 'data-local-ports'
export const PLUGIN_STORAGE_DIRECTORY_NAMES: readonly string[] = Object.freeze([PLUGIN_DATA_DIRECTORY, PLUGIN_LOCAL_PORTS_DATA_DIRECTORY])

// 儲存目錄是 manifest 的純函數：能列出連接埠的版本讀寫另一個目錄，能連網的版本永遠讀不到。
export function pluginStorageDirectoryName(manifest: Pick<PluginManifest, 'permissions'>): string {
  return manifest.permissions.localPorts ? PLUGIN_LOCAL_PORTS_DATA_DIRECTORY : PLUGIN_DATA_DIRECTORY
}
