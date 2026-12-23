import * as path from 'node:path'
import { currentAgentConfigDirs, writableAgentConfigDir } from '../agent-config-dirs.ts'
import type { ConfigWriteResult } from '../safe-config-write.ts'
import { setupEnvironment } from '../setup-environment.ts'
import { fileExistsAsync, readFileAsync, removeFile, writeManagedAsync } from './files.ts'
import type { AgentInstaller, ConfigDirInstall } from './installer.ts'
import { openCodePluginContent } from './opencode-plugin.ts'
import { IS_MAC, configDirLocations, eventTokenPath, homeDir, permissionTokenPath } from './paths.ts'
import { ensureTokenAsync } from './tokens.ts'

// OpenCode scans "plugin" (singular), not "plugins", and only picks up .js files there, not .mjs.
function openCodeCliPluginPathIn(configDir: string): string {
  return path.join(configDir, 'plugin', 'desktop-pet.js')
}

export function openCodeCliPluginPath(): string {
  return openCodeCliPluginPathIn(currentAgentConfigDirs().opencode.path)
}

export function openCodeDesktopPluginPath(): string {
  if (IS_MAC) {
    return path.join(homeDir(), 'Library', 'Application Support', 'opencode', 'plugin', 'desktop-pet.js')
  }
  return path.join(setupEnvironment().appData(), 'opencode', 'plugin', 'desktop-pet.js')
}

export async function openCodePluginIsCurrent(kind: 'cli' | 'desktop'): Promise<boolean> {
  const target = kind === 'cli' ? openCodeCliPluginPath() : openCodeDesktopPluginPath()
  const deployed = await readFileAsync(target)
  return deployed !== null
    && deployed === openCodePluginContent(kind === 'cli' ? 'opencode-cli' : 'opencode-desktop')
}

async function installOpenCode(): Promise<ConfigWriteResult[]> {
  // Checked before anything is written, so an unusable XDG_CONFIG_HOME leaves no half install.
  const cliPlugin = openCodeCliPluginPathIn(writableAgentConfigDir(currentAgentConfigDirs().opencode))
  await ensureTokenAsync(eventTokenPath(), 'event')
  await ensureTokenAsync(permissionTokenPath(), 'permission')
  return [
    await writeManagedAsync(openCodeDesktopPluginPath(), openCodePluginContent('opencode-desktop')),
    await writeManagedAsync(cliPlugin, openCodePluginContent('opencode-cli')),
  ]
}

async function uninstallOpenCode(): Promise<boolean> {
  await removeFile(openCodeDesktopPluginPath())
  for (const dir of configDirLocations(currentAgentConfigDirs().opencode)) await removeFile(openCodeCliPluginPathIn(dir))
  return false
}

export const openCodeInstaller = {
  installsByDefault: true,
  needsNode: false,
  install: installOpenCode,
  uninstall: uninstallOpenCode,
  fileIn: openCodeCliPluginPathIn,
  isInstalled: fileExistsAsync,
} satisfies AgentInstaller & ConfigDirInstall
