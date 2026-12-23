import { errorMessage } from '../error-message.ts'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import type { AdapterConfigDirStatus } from '#shared/types/agent-adapter.ts'
import { currentAgentConfigDirs, type AgentConfigDirKind } from '../agent-config-dirs.ts'
import { writeTextAtomicAsync, type ConfigWriteResult } from '../safe-config-write.ts'
import { claudeCodeInstaller, claudeDesktopInstaller, upgradeClaudeCodeHooksOnceUnlocked } from './claude.ts'
import { codexInstaller } from './codex.ts'
import { fileExistsAsync, removeFile } from './files.ts'
import { ensurePresentationMcpScriptAsync, installHookScript } from './hook-script.ts'
import type { AgentInstaller, ConfigDirInstall, IntegrationTarget } from './installer.ts'
import { openCodeCliPluginPath, openCodeDesktopPluginPath, openCodeInstaller } from './opencode.ts'
import { openCodePluginContent } from './opencode-plugin.ts'
import { DEPLOYED_PATHS, IS_WIN, configDirLocations, hookScriptDeployPath, hookScriptPath, hookWrapperPath } from './paths.ts'
import { ensureEventToken, ensurePermissionToken, ensurePresentationToken } from './tokens.ts'

/** 鍵的順序就是安裝與移除的執行順序。 */
export const AGENT_INSTALLERS = {
  opencode: openCodeInstaller,
  codex: codexInstaller,
  claude: claudeDesktopInstaller,
  claudeCode: claudeCodeInstaller,
} as const satisfies Record<IntegrationTarget, AgentInstaller>

const INSTALLERS = Object.entries(AGENT_INSTALLERS) as Array<[IntegrationTarget, AgentInstaller]>

const CONFIG_DIR_INSTALLS = {
  claude: claudeCodeInstaller,
  codex: codexInstaller,
  opencode: openCodeInstaller,
} as const satisfies Partial<Record<AgentConfigDirKind, ConfigDirInstall>>

// The hook script (and Windows wrapper) is shared by Codex, Claude Code and Claude Desktop.
// Remove it only when no remaining config still points at it.
async function releaseSharedHookScript(): Promise<void> {
  const references = await Promise.all(INSTALLERS.map(([, installer]) => installer.referencesHookScript?.() ?? false))
  if (references.some(Boolean)) return
  await removeFile(hookScriptPath())
  await removeFile(hookWrapperPath())
}

async function uninstallOne(installer: AgentInstaller): Promise<void> {
  if (await installer.uninstall()) await releaseSharedHookScript()
}

async function installIntegrationUnlocked(target?: IntegrationTarget): Promise<ConfigWriteResult[]> {
  if (target && Object.hasOwn(AGENT_INSTALLERS, target)) return AGENT_INSTALLERS[target].install()
  const results: ConfigWriteResult[] = []
  for (const [, installer] of INSTALLERS) {
    if (installer.installsByDefault) results.push(...await installer.install())
  }
  return results
}

async function cleanupDeployDirectory(): Promise<void> {
  await Promise.all(DEPLOYED_PATHS.map(deployedPath => removeFile(deployedPath())))
  try { await fsp.rmdir(hookScriptDeployPath()) } catch { /* not empty: user files stay */ }
}

// Every step runs even if an earlier one is refused; failures are reported together afterwards.
async function uninstallIntegrationUnlocked(target?: IntegrationTarget | 'all'): Promise<void> {
  if (target && target !== 'all' && Object.hasOwn(AGENT_INSTALLERS, target)) return uninstallOne(AGENT_INSTALLERS[target])
  const failures: string[] = []
  for (const [name, installer] of INSTALLERS) {
    try { await uninstallOne(installer) } catch (error) {
      failures.push(`${name}: ${errorMessage(error)}`)
    }
  }
  if (target === 'all' && failures.length === 0) await cleanupDeployDirectory()
  if (failures.length > 0) throw new Error(failures.join('\n'))
}

// The automatic startup refresh must never fail on Node, so nothing here is strict.
async function repairWindowsInstalledHooks(): Promise<void> {
  if (!IS_WIN) return
  let changed = false
  // 依序執行：兩個修復可能寫到同一批檔案。
  for (const [, installer] of INSTALLERS) {
    if (await installer.repairLegacyHooks?.()) changed = true
  }
  if (changed) await installHookScript(false)
}

// Token 要在啟動當下同步拿到（事件／權限 server 立刻要用），其餘檔案改寫丟到背景，不阻塞啟動。
export function refreshInstalledIntegrationScripts(appVersion?: string, options: { deferAgentConfig?: boolean } = {}): string {
  const token = ensureEventToken()
  ensurePermissionToken()
  ensurePresentationToken()
  void refreshInstalledIntegrationScriptsAsync(appVersion, options)
  return token
}

export function refreshInstalledIntegrationScriptsAsync(appVersion?: string, options: { deferAgentConfig?: boolean } = {}): Promise<void> {
  return serializeInstaller(async () => {
    // A read-only home directory must not prevent the pet from starting; the bridge can be repaired from Setup later.
    try {
      await ensurePresentationMcpScriptAsync()
    } catch (error) {
      console.error('Presentation MCP script refresh skipped', error)
    }
    try {
      if (await fileExistsAsync(hookScriptPath())) await installHookScript(false)
      if (await fileExistsAsync(openCodeDesktopPluginPath())) {
        await writeTextAtomicAsync(openCodeDesktopPluginPath(), openCodePluginContent('opencode-desktop'))
      }
    } catch (error) {
      console.error('Installed integration refresh skipped', error)
    }
    if (!options.deferAgentConfig) await refreshAgentConfigIntegrationsUnlocked(appVersion)
  })
}

// Runs after agentConfigEnvReady() (the folders can come from a login-shell lookup); leftovers in the
// default location are reported by agentConfigDirStatus() and never rewritten unasked.
async function refreshAgentConfigIntegrationsUnlocked(appVersion?: string): Promise<void> {
  try {
    if (await fileExistsAsync(openCodeCliPluginPath())) {
      await writeTextAtomicAsync(openCodeCliPluginPath(), openCodePluginContent('opencode-cli'))
    }
    await repairWindowsInstalledHooks()
  } catch (error) {
    console.error('Installed integration refresh skipped', error)
  }
  try {
    if (appVersion) await upgradeClaudeCodeHooksOnceUnlocked(appVersion)
  } catch (error) {
    console.error('Claude Code hook upgrade skipped', error)
  }
}

export async function agentPresence(): Promise<{ codex: boolean, claude: boolean, opencode: boolean }> {
  const dirs = currentAgentConfigDirs()
  const [codex, claude, opencodeCli, opencodeDesktop] = await Promise.all([
    fileExistsAsync(dirs.codex.path),
    fileExistsAsync(dirs.claude.path),
    fileExistsAsync(path.dirname(openCodeInstaller.fileIn(dirs.opencode.path))),
    fileExistsAsync(path.dirname(openCodeDesktopPluginPath())),
  ])
  return { codex, claude, opencode: opencodeCli || opencodeDesktop }
}

export async function agentConfigDirStatus(kind: keyof typeof CONFIG_DIR_INSTALLS): Promise<AdapterConfigDirStatus> {
  const dir = currentAgentConfigDirs()[kind]
  const [, staleDir] = configDirLocations(dir)
  const { fileIn, isInstalled } = CONFIG_DIR_INSTALLS[kind]
  const staleFile = staleDir === undefined ? undefined : fileIn(staleDir)
  return {
    variable: dir.variable,
    path: dir.path,
    source: dir.source,
    ...(dir.ignored ? { ignored: dir.ignored } : {}),
    ...(staleFile !== undefined && await isInstalled(staleFile) ? { staleLocation: staleFile } : {}),
  }
}

// 安裝／移除／修復都會改同幾個設定檔，兩個請求交錯（讀 → 讀 → 寫 → 寫）會互相蓋掉，所以一次只跑一個。
let installerQueue: Promise<unknown> = Promise.resolve()

export function serializeInstaller<T>(task: () => Promise<T>): Promise<T> {
  // 不能寫成 then(task, task)：那會把前一個任務的結果／錯誤當成參數傳進這個任務。
  const run = installerQueue.then(() => task(), () => task())
  installerQueue = run.catch(() => {})
  return run
}

export function installIntegration(target?: IntegrationTarget): Promise<ConfigWriteResult[]> {
  return serializeInstaller(() => installIntegrationUnlocked(target))
}

export function uninstallIntegration(target?: IntegrationTarget | 'all'): Promise<void> {
  return serializeInstaller(() => uninstallIntegrationUnlocked(target))
}

export function refreshAgentConfigIntegrations(appVersion?: string): Promise<void> {
  return serializeInstaller(() => refreshAgentConfigIntegrationsUnlocked(appVersion))
}
