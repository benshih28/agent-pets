import * as path from 'node:path'
import { CLAUDE_PERMISSION_HOOK_TIMEOUT_SECONDS } from '#shared/types/permission.ts'
import { currentAgentConfigDirs, writableAgentConfigDir } from '../agent-config-dirs.ts'
import {
  type AgentHooksFile,
  type HookMatcherEntry,
  agentHooksFor,
  ensureAgentPetsHookEntries,
  fileHasAgentPetsHooksAsync,
  isLegacyElectronHook,
  mergeAgentPetsHooksFile,
  removeAgentPetsHooksFile,
  removeJsonKeyFile,
  rewriteAgentPetsHookCommands,
  setJsonKeyFile,
} from '../hook-config.ts'
import { readConfigTextAsync, writeTextAtomicAsync, type ConfigWriteResult } from '../safe-config-write.ts'
import { setupEnvironment } from '../setup-environment.ts'
import { fileExistsAsync, readFileAsync } from './files.ts'
import { installHookScript } from './hook-script.ts'
import type { AgentInstaller, ConfigDirInstall } from './installer.ts'
import { findNodeBin, requireNodeBin } from './node-runtime.ts'
import { IS_MAC, claudeHooksUpgradeMarkerPath, configDirLocations, homeDir, hookScriptPath } from './paths.ts'

export function claudeDesktopConfigPath(): string {
  if (IS_MAC) {
    return path.join(homeDir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
  }
  return path.join(setupEnvironment().appData(), 'Claude', 'claude_desktop_config.json')
}

function claudeCodeSettingsPathIn(configDir: string): string {
  return path.join(configDir, 'settings.json')
}

export function claudeCodeSettingsPath(): string {
  return claudeCodeSettingsPathIn(currentAgentConfigDirs().claude.path)
}

async function installClaude(): Promise<ConfigWriteResult[]> {
  const scripts = await installHookScript()
  return [...scripts, await setJsonKeyFile(claudeDesktopConfigPath(), 'agent', hookScriptPath())]
}

async function uninstallClaude(): Promise<boolean> {
  const configFile = claudeDesktopConfigPath()
  if (await fileExistsAsync(configFile)) {
    await removeJsonKeyFile(configFile, 'agent', hookScriptPath())
  }
  return true
}

async function claudeDesktopPointsAtHookScript(): Promise<boolean> {
  try {
    const desktop = await readConfigTextAsync(claudeDesktopConfigPath())
    return Boolean(desktop) && JSON.parse(desktop!)?.agent === hookScriptPath()
  } catch {
    return false
  }
}

// Claude Desktop's `agent` key is not a documented setting: not written by default (still removed on uninstall).
export const claudeDesktopInstaller = {
  installsByDefault: false,
  needsNode: false,
  install: installClaude,
  uninstall: uninstallClaude,
  referencesHookScript: claudeDesktopPointsAtHookScript,
} satisfies AgentInstaller

interface HookEventSpec {
  /** 綁定工具的事件要寫 matcher。 */
  tool?: true
  /** 第一版之後才加的事件：舊安裝要靠啟動升級補上。 */
  addedLater?: true
  timeout?: number
}

// Only PermissionRequest may wait (for a pet answer); every other event keeps Claude Code's default timeout.
const CLAUDE_CODE_HOOKS = {
  SessionStart: {},
  UserPromptSubmit: {},
  PreToolUse: { tool: true },
  PermissionRequest: { tool: true, addedLater: true, timeout: CLAUDE_PERMISSION_HOOK_TIMEOUT_SECONDS },
  PostToolUse: { tool: true },
  PostToolUseFailure: { tool: true, addedLater: true },
  Notification: {},
  Stop: {},
  StopFailure: { addedLater: true },
  PreCompact: { addedLater: true },
  PostCompact: { addedLater: true },
  SessionEnd: {},
} as const satisfies Record<string, HookEventSpec>
type ClaudeCodeHookEvent = keyof typeof CLAUDE_CODE_HOOKS

const hookSpec = (event: ClaudeCodeHookEvent): HookEventSpec => CLAUDE_CODE_HOOKS[event]

export const CLAUDE_CODE_HOOK_EVENTS = Object.keys(CLAUDE_CODE_HOOKS) as ClaudeCodeHookEvent[]

function claudeCodeHooksJson(): AgentHooksFile<ClaudeCodeHookEvent> {
  const hook = hookScriptPath()
  const nodeBin = requireNodeBin()
  // matcher 放在 hooks 之後，維持既有 settings.json 的鍵順序。
  const entry = (event: ClaudeCodeHookEvent): HookMatcherEntry => {
    const { timeout, tool } = hookSpec(event)
    return {
      hooks: [{ type: 'command', command: nodeBin, args: [hook, 'claude'], ...(timeout ? { timeout } : {}) }],
      ...(tool ? { matcher: '*' } : {}),
    }
  }

  return { hooks: agentHooksFor(CLAUDE_CODE_HOOK_EVENTS, entry) }
}

async function installClaudeCode(): Promise<ConfigWriteResult[]> {
  const configDir = writableAgentConfigDir(currentAgentConfigDirs().claude)
  const scripts = await installHookScript()
  return [...scripts, await mergeAgentPetsHooksFile(claudeCodeSettingsPathIn(configDir), claudeCodeHooksJson().hooks)]
}

// 從安裝清單推導而非另外手寫：新增事件時不可能漏掉升級（StopFailure 曾因此從未補給舊安裝）。
export const CLAUDE_CODE_UPGRADE_EVENTS: readonly ClaudeCodeHookEvent[] = CLAUDE_CODE_HOOK_EVENTS.filter(event => hookSpec(event).addedLater)

// Handlers for the original events are never re-added: the user may have removed them on purpose.
export async function upgradeClaudeCodeHooksUnlocked(): Promise<ConfigWriteResult | null> {
  return ensureAgentPetsHookEntries(claudeCodeSettingsPath(), CLAUDE_CODE_UPGRADE_EVENTS.map(event => ({
    event,
    ...(hookSpec(event).tool ? { matcher: '*' } : {}),
    ...(hookSpec(event).timeout ? { timeout: hookSpec(event).timeout } : {}),
  })))
}

// At most once per app version, so an entry the user removed on purpose is not added back on every launch.
export async function upgradeClaudeCodeHooksOnceUnlocked(appVersion: string): Promise<ConfigWriteResult | null> {
  const marker = claudeHooksUpgradeMarkerPath()
  if (((await readFileAsync(marker)) ?? '').trim() === appVersion) return null
  const result = await upgradeClaudeCodeHooksUnlocked()
  await writeTextAtomicAsync(marker, `${appVersion}\n`)
  return result
}

async function uninstallClaudeCode(): Promise<boolean> {
  const candidates = configDirLocations(currentAgentConfigDirs().claude).map(claudeCodeSettingsPathIn)
  const present = await Promise.all(candidates.map(fileExistsAsync))
  const settingsFiles = candidates.filter((_file, index) => present[index])
  if (settingsFiles.length === 0) return false
  for (const settingsFile of settingsFiles) await removeAgentPetsHooksFile(settingsFile)
  return true
}

async function repairLegacyClaudeCodeHooks(): Promise<boolean> {
  const nodeBin = await findNodeBin()
  if (!nodeBin) return false // cannot repair without a real Node path
  const args = [hookScriptPath(), 'claude']
  return rewriteAgentPetsHookCommands(claudeCodeSettingsPath(), (hook) => {
    // Never rewrite user config just because the Node path changed: only repair hooks that run through the Electron executable.
    if (!isLegacyElectronHook(hook)) return false
    if (hook.command === nodeBin && JSON.stringify(hook.args) === JSON.stringify(args)) return false
    hook.command = nodeBin
    hook.args = [...args]
    return true
  })
}

export const claudeCodeInstaller = {
  installsByDefault: true,
  needsNode: true,
  install: installClaudeCode,
  uninstall: uninstallClaudeCode,
  referencesHookScript: async () => (await Promise.all(
    configDirLocations(currentAgentConfigDirs().claude).map(dir => fileHasAgentPetsHooksAsync(claudeCodeSettingsPathIn(dir))),
  )).some(Boolean),
  repairLegacyHooks: repairLegacyClaudeCodeHooks,
  fileIn: claudeCodeSettingsPathIn,
  isInstalled: fileHasAgentPetsHooksAsync,
} satisfies AgentInstaller & ConfigDirInstall
