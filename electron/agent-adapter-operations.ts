import { isAbsolute } from 'node:path'
import type { AdapterInstallTarget, InstallReport } from '#shared/types/agent-adapter.ts'
import { reportFromWrites } from './install-outcome.ts'
import { check, projectAdapterCapabilities, type AgentAdapterOperations, type AdapterInspection, type InspectedAdapterId } from './agent-adapter.ts'
import { configuredHookExecutableFromRoot, rootRunsHook, type HookAgentArgument } from './hook-config.ts'
import { agentConfigEnvReady } from './agent-config-dirs.ts'
import { isRecord } from '#shared/utils/value-guards.ts'
import { claudeCodeSettingsPath } from './integrations/claude.ts'
import { codexConfigPath, codexHooksPath } from './integrations/codex.ts'
import { isCodexHooksFeatureEnabled } from './integrations/codex-config.ts'
import { fileExistsAsync, readFileAsync } from './integrations/files.ts'
import { hookScriptIsCurrent } from './integrations/hook-script.ts'
import { hookNodeExecutable, inspectNodeBin, prepareNodeForInstall } from './integrations/node-runtime.ts'
import { openCodeCliPluginPath, openCodeDesktopPluginPath, openCodePluginIsCurrent } from './integrations/opencode.ts'
import { hookScriptPath, hookWrapperPath } from './integrations/paths.ts'
import { AGENT_INSTALLERS, agentConfigDirStatus, agentPresence, installIntegration, uninstallIntegration } from './integrations/registry.ts'

async function readHookConfig(settingsPath: string, agent: HookAgentArgument): Promise<{ configured: boolean, root: Record<string, unknown> | null }> {
  const raw = await readFileAsync(settingsPath)
  if (!raw) return { configured: false, root: null }
  try {
    const root: unknown = JSON.parse(raw)
    if (!isRecord(root)) return { configured: false, root: null }
    return { configured: rootRunsHook(root, [hookScriptPath(), hookWrapperPath()], agent), root }
  } catch {
    return { configured: false, root: null }
  }
}

async function nodeCheck(root: Record<string, unknown> | null) {
  const executable = root ? configuredHookExecutableFromRoot(root) : null
  if (executable === null) return check('node', 'fail', 'No Node.js executable is configured for the hook.')
  // A bare "node" depends on PATH, which GUI-launched agents often lack.
  const node = await hookNodeExecutable(executable)
  const usable = node !== null && isAbsolute(node) && await fileExistsAsync(node) && (await inspectNodeBin(node)).supported
  return check('node', usable ? 'pass' : 'fail', usable
    ? 'The Node.js executable used by the hook exists and meets the required version.'
    : 'The Node.js executable used by the hook was not found or does not meet the required version.')
}

function agentPresenceCheck(found: boolean) {
  return check('agent-present', found ? 'pass' : 'warn', found
    ? 'The tool has been used on this machine.'
    : 'No configuration folder for this tool was found; it may not be installed.')
}

async function inspectOpenCode(): Promise<AdapterInspection> {
  const [cli, desktop] = await Promise.all([fileExistsAsync(openCodeCliPluginPath()), fileExistsAsync(openCodeDesktopPluginPath())])
  const installed = cli || desktop
  const [cliOutdated, desktopOutdated] = await Promise.all([
    cli ? openCodePluginIsCurrent('cli').then(current => !current) : false,
    desktop ? openCodePluginIsCurrent('desktop').then(current => !current) : false,
  ])
  const outdated = cliOutdated || desktopOutdated
  const [presence, configDir] = await Promise.all([agentPresence(), agentConfigDirStatus('opencode')])
  const health = !installed ? 'needs_install' : outdated ? 'degraded' : 'ready'
  return {
    installed,
    health,
    message: installed ? 'At least one OpenCode plugin is installed.' : 'The OpenCode plugin is not installed.',
    checks: [
      check('opencode-cli', cli ? 'pass' : 'warn', cli ? 'OpenCode CLI plugin found.' : 'OpenCode CLI plugin not found.'),
      check('opencode-desktop', desktop ? 'pass' : 'warn', desktop ? 'OpenCode Desktop plugin found.' : 'OpenCode Desktop plugin not found.'),
      ...(installed ? [check('plugin-current', outdated ? 'warn' : 'pass', outdated ? 'An installed plugin is out of date.' : 'Installed plugins are current.')] : []),
      check('permission-channel', 'pass', 'Permission replies use a dedicated local broker channel.'),
      agentPresenceCheck(presence.opencode),
    ],
    configDir,
  }
}

async function inspectCodex(): Promise<AdapterInspection> {
  const [hooks, script, codexConfig, hookConfig, presence, configDir] = await Promise.all([
    fileExistsAsync(codexHooksPath()),
    fileExistsAsync(hookScriptPath()),
    readFileAsync(codexConfigPath()),
    readHookConfig(codexHooksPath(), 'codex'),
    agentPresence(),
    agentConfigDirStatus('codex'),
  ])
  const enabled = isCodexHooksFeatureEnabled(codexConfig)
  const { configured, root } = hookConfig
  const [node, current] = await Promise.all([configured ? nodeCheck(root) : null, script ? hookScriptIsCurrent() : true])
  const outdated = !current
  const healthy = hooks && script && configured && enabled && node?.status !== 'fail' && !outdated
  const partiallyInstalled = hooks || script || configured
  return {
    installed: hooks && script && configured && enabled,
    health: healthy ? 'ready' : partiallyInstalled ? 'degraded' : 'needs_install',
    message: healthy ? 'Codex hooks are set up.' : 'Codex hooks need to be installed or repaired.',
    checks: [
      check('hooks-file', hooks ? 'pass' : 'fail', hooks ? 'Codex hooks.json found.' : 'Codex hooks.json not found.'),
      check('hooks-enabled', enabled ? 'pass' : 'fail', enabled ? 'Codex hooks are enabled.' : 'Codex hooks are not enabled in config.toml.'),
      check('hook-script', script ? 'pass' : 'fail', script ? 'Shared hook script found.' : 'Shared hook script not found.'),
      ...(script ? [check('hook-script-current', outdated ? 'warn' : 'pass', outdated ? 'The hook script is out of date.' : 'The hook script is current.')] : []),
      check('hook-command', configured ? 'pass' : 'fail', configured ? 'The Agent Pets hook command is configured.' : 'The Agent Pets hook command is not configured.'),
      ...(node ? [node] : []),
      agentPresenceCheck(presence.codex),
    ],
    configDir,
  }
}

async function inspectClaudeCode(): Promise<AdapterInspection> {
  const [settings, script, hookConfig, presence, configDir] = await Promise.all([
    fileExistsAsync(claudeCodeSettingsPath()),
    fileExistsAsync(hookScriptPath()),
    readHookConfig(claudeCodeSettingsPath(), 'claude'),
    agentPresence(),
    agentConfigDirStatus('claude'),
  ])
  const { configured, root } = hookConfig
  const [node, current] = await Promise.all([configured ? nodeCheck(root) : null, script ? hookScriptIsCurrent() : true])
  const outdated = !current
  const healthy = settings && script && configured && node?.status !== 'fail' && !outdated
  const partiallyInstalled = settings || script || configured
  return {
    installed: settings && script && configured,
    health: healthy ? 'ready' : partiallyInstalled ? 'degraded' : 'needs_install',
    message: healthy ? 'Claude Code hooks are set up.' : 'Claude Code hooks need to be installed or repaired.',
    checks: [
      check('settings-file', settings ? 'pass' : 'fail', settings ? 'Claude Code settings found.' : 'Claude Code settings not found.'),
      check('hook-script', script ? 'pass' : 'fail', script ? 'Shared hook script found.' : 'Shared hook script not found.'),
      ...(script ? [check('hook-script-current', outdated ? 'warn' : 'pass', outdated ? 'The hook script is out of date.' : 'The hook script is current.')] : []),
      check('hook-command', configured ? 'pass' : 'fail', configured ? 'The Agent Pets hook command is configured.' : 'The Agent Pets hook command is not configured.'),
      ...(node ? [node] : []),
      agentPresenceCheck(presence.claude),
    ],
    configDir,
  }
}

export interface AgentAdapterOperationsOptions {
  claudePermissionRespondEnabled?: () => boolean
}

export function createAgentAdapterOperations(options: AgentAdapterOperationsOptions = {}): AgentAdapterOperations {
  return {
    capabilities: (id, base) => projectAdapterCapabilities(id, base, options.claudePermissionRespondEnabled?.() === true),
    async inspect(id: InspectedAdapterId): Promise<AdapterInspection> {
      switch (id) {
        case 'opencode': return inspectOpenCode()
        case 'codex': return inspectCodex()
        case 'claude-code': return inspectClaudeCode()
      }
    },
    ready: agentConfigEnvReady,
    async prepare(target: AdapterInstallTarget): Promise<void> {
      if (AGENT_INSTALLERS[target].needsNode) await prepareNodeForInstall()
    },
    async install(target: AdapterInstallTarget): Promise<InstallReport> {
      return reportFromWrites(await installIntegration(target))
    },
    uninstall(target: AdapterInstallTarget): Promise<void> {
      return uninstallIntegration(target)
    },
  }
}
