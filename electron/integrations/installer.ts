import type { ConfigWriteResult } from '../safe-config-write.ts'

export type IntegrationTarget = 'opencode' | 'codex' | 'claude' | 'claudeCode'

export interface AgentInstaller {
  /** 沒指定目標的安裝是否包含它。 */
  installsByDefault: boolean
  /** 寫出的設定是否內嵌 Node 執行檔路徑。 */
  needsNode: boolean
  install(): Promise<ConfigWriteResult[]>
  /** true 代表移除後共用 hook 腳本可能已無人引用。 */
  uninstall(): Promise<boolean>
  /** 有實作者代表它的設定可能指向共用 hook 腳本。 */
  referencesHookScript?(): Promise<boolean>
  /** 僅 Windows：修掉指向 Electron 執行檔的舊 hook，回傳是否改了檔案。 */
  repairLegacyHooks?(): Promise<boolean>
}

/** 設定目錄可被環境變數搬移的工具：判斷某個目錄裡是否留有我們的安裝。 */
export interface ConfigDirInstall {
  fileIn(configDir: string): string
  isInstalled(file: string): Promise<boolean>
}
