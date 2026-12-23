import type { PluginManifest } from '#shared/types/plugin.ts'
import { readsIsolatedHostData } from '#shared/utils/plugin-host-data.ts'

export const PLUGIN_DATA_DIRECTORY = 'data'
export const PLUGIN_LOCAL_PORTS_DATA_DIRECTORY = 'data-local-ports'
export const PLUGIN_STORAGE_DIRECTORY_NAMES: readonly string[] = Object.freeze([PLUGIN_DATA_DIRECTORY, PLUGIN_LOCAL_PORTS_DATA_DIRECTORY])

// 儲存目錄是 manifest 的純函數：讀得到隔離資料的版本用另一個目錄，能連網的版本永遠讀不到。
// 目錄名稱是第一種隔離資料（連接埠）留下的，已在使用者磁碟上，不能改。
export function pluginStorageDirectoryName(manifest: Pick<PluginManifest, 'permissions'>): string {
  return readsIsolatedHostData(manifest.permissions) ? PLUGIN_LOCAL_PORTS_DATA_DIRECTORY : PLUGIN_DATA_DIRECTORY
}
