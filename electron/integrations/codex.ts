import * as path from 'node:path'
import { currentAgentConfigDirs, writableAgentConfigDir } from '../agent-config-dirs.ts'
import {
  type AgentHooksFile,
  type HookMatcherEntry,
  agentHooksFor,
  editConfigFile,
  fileHasAgentPetsHooksAsync,
  isLegacyElectronHook,
  mergeAgentPetsHooksFile,
  removeAgentPetsHooksFile,
  rewriteAgentPetsHookCommands,
} from '../hook-config.ts'
import { writeTextAtomicAsync, type ConfigWriteResult } from '../safe-config-write.ts'
import { codexHookCommand, disableCodexHooksFeatureText, enableCodexHooksFeatureText } from './codex-config.ts'
import { fileExistsAsync, removeFile } from './files.ts'
import { installHookScript } from './hook-script.ts'
import type { AgentInstaller, ConfigDirInstall } from './installer.ts'
import { requireNodeBin } from './node-runtime.ts'
import { IS_WIN, codexFeatureMarkerPath, configDirLocations, hookScriptPath, hookWrapperPath } from './paths.ts'

// Codex Desktop shares CODEX_HOME with the CLI but exposes no separate integration API, so this file only
// guarantees CLI support; Desktop depends on whether that build runs the same hook pipeline.
function codexHooksPathIn(codexHome: string): string {
  return path.join(codexHome, 'hooks.json')
}

function codexConfigPathIn(codexHome: string): string {
  return path.join(codexHome, 'config.toml')
}

export function codexHooksPath(): string {
  return codexHooksPathIn(currentAgentConfigDirs().codex.path)
}

export function codexConfigPath(): string {
  return codexConfigPathIn(currentAgentConfigDirs().codex.path)
}

async function enableCodexHooksFeature(filePath: string): Promise<ConfigWriteResult> {
  let added = false
  const result = await editConfigFile(filePath, raw => {
    const next = enableCodexHooksFeatureText(raw ?? '')
    added = next.added
    return next.content
  })
  if (added) {
    try { await writeTextAtomicAsync(codexFeatureMarkerPath(), '1\n') } catch { /* marker is best effort */ }
  }
  return result!
}

async function disableCodexHooksFeature(filePath: string): Promise<void> {
  let emptied = false
  const result = await editConfigFile(filePath, existing => {
    if (existing === null) return null
    const next = disableCodexHooksFeatureText(existing)
    emptied = next === ''
    return next === existing ? null : next
  })
  if (result && emptied) await removeFile(filePath)
}

export const CODEX_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'Stop',
  'SessionEnd',
] as const
type CodexHookEvent = (typeof CODEX_HOOK_EVENTS)[number]

const CODEX_HOOKS_DESCRIPTION = 'Agent Pets lifecycle hooks for Codex CLI.'

// 型別不管鍵順序；codexHooksJson 要把 description 寫在 hooks 前面，新安裝的 hooks.json 依此寫出。
type CodexHooksFile = { description: string } & AgentHooksFile<CodexHookEvent>

function codexHooksJson(): CodexHooksFile {
  const hook = hookScriptPath()
  const nodeBin = IS_WIN ? '' : requireNodeBin()
  const command = codexHookCommand({ isWindows: IS_WIN, nodeBin, hookScript: hook, wrapper: hookWrapperPath() })
  const entry = (): HookMatcherEntry => ({
    hooks: [{ type: 'command', command, statusMessage: 'Updating Agent Pets status' }],
  })

  return {
    description: CODEX_HOOKS_DESCRIPTION,
    hooks: agentHooksFor(CODEX_HOOK_EVENTS, entry),
  }
}

async function installCodex(): Promise<ConfigWriteResult[]> {
  const codexHome = writableAgentConfigDir(currentAgentConfigDirs().codex)
  const results: ConfigWriteResult[] = await installHookScript()

  const { hooks, ...defaults } = codexHooksJson()
  results.push(await mergeAgentPetsHooksFile(codexHooksPathIn(codexHome), hooks, defaults))

  results.push(await enableCodexHooksFeature(codexConfigPathIn(codexHome)))
  return results
}

const CODEX_HOOKS_OWNED_TOP_LEVEL = { description: CODEX_HOOKS_DESCRIPTION }

async function uninstallCodex(): Promise<boolean> {
  const [codexHome, ...staleHomes] = configDirLocations(currentAgentConfigDirs().codex)
  await removeAgentPetsHooksFile(codexHooksPathIn(codexHome), CODEX_HOOKS_OWNED_TOP_LEVEL)
  // The old location keeps its config.toml: the marker cannot tell which folder we enabled
  // `hooks = true` in, and a leftover feature flag without our hooks changes nothing.
  for (const stale of staleHomes) await removeAgentPetsHooksFile(codexHooksPathIn(stale), CODEX_HOOKS_OWNED_TOP_LEVEL)
  if (await fileExistsAsync(codexFeatureMarkerPath())) await disableCodexHooksFeature(codexConfigPathIn(codexHome))
  await removeFile(codexFeatureMarkerPath())
  return true
}

async function repairLegacyCodexHooks(): Promise<boolean> {
  const command = codexHookCommand({ isWindows: true, nodeBin: '', hookScript: hookScriptPath(), wrapper: hookWrapperPath() })
  return rewriteAgentPetsHookCommands(codexHooksPath(), (hook) => {
    // Never rewrite user config just because the Node path changed: only repair hooks that run through the Electron executable.
    if (!isLegacyElectronHook(hook)) return false
    let changed = false
    if (hook.command !== command) {
      hook.command = command
      changed = true
    }
    if ('args' in hook) {
      delete hook.args
      changed = true
    }
    return changed
  })
}

export const codexInstaller = {
  installsByDefault: true,
  needsNode: true,
  install: installCodex,
  uninstall: uninstallCodex,
  referencesHookScript: async () => (await Promise.all(
    configDirLocations(currentAgentConfigDirs().codex).map(dir => fileHasAgentPetsHooksAsync(codexHooksPathIn(dir))),
  )).some(Boolean),
  repairLegacyHooks: repairLegacyCodexHooks,
  fileIn: codexHooksPathIn,
  isInstalled: fileHasAgentPetsHooksAsync,
} satisfies AgentInstaller & ConfigDirInstall
