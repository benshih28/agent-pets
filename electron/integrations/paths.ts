import * as path from 'node:path'
import { DEPLOY_DIR_NAME, DEPLOY_FILES } from '#shared/types/local-wire.ts'
import type { ResolvedConfigDir } from '../agent-config-dirs.ts'
import { setupEnvironment } from '../setup-environment.ts'

export const IS_WIN = process.platform === 'win32'
export const IS_MAC = process.platform === 'darwin'

export function homeDir(): string {
  return setupEnvironment().homeDir()
}

// The user may have set the variable after installing, so the default folder can hold an older install.
export function configDirLocations(dir: ResolvedConfigDir): [resolved: string, ...stale: string[]] {
  return samePath(dir.path, dir.defaultPath) ? [dir.path] : [dir.path, dir.defaultPath]
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => (IS_WIN ? path.resolve(value).toLowerCase() : path.resolve(value))
  return normalize(left) === normalize(right)
}

export function hookScriptDeployPath(): string {
  return path.join(homeDir(), DEPLOY_DIR_NAME)
}

function deployed(name: string): string {
  return path.join(hookScriptDeployPath(), name)
}

export const hookScriptPath = (): string => deployed(DEPLOY_FILES.hookScript)
export const hookWrapperPath = (): string => deployed(DEPLOY_FILES.hookWrapper)
export const eventTokenPath = (): string => deployed(DEPLOY_FILES.eventToken)
export const permissionTokenPath = (): string => deployed(DEPLOY_FILES.permissionToken)
export const presentationTokenPath = (): string => deployed(DEPLOY_FILES.presentationToken)
export const presentationMcpScriptPath = (): string => deployed(DEPLOY_FILES.presentationMcpScript)
// Opt-in marker read by agent-hook.mjs; the main process still checks its own persisted preference before accepting any request.
export const claudePermissionRespondPath = (): string => deployed(DEPLOY_FILES.claudePermissionRespond)
// Records that Agent Pets (not the user) added `hooks = true`, so uninstall only reverts what we changed.
export const codexFeatureMarkerPath = (): string => deployed('codex-hooks-feature-added')
export const claudeHooksUpgradeMarkerPath = (): string => deployed('claude-hooks-upgraded')

/** 完整清除只刪這份清單；部署目錄裡新增檔案時要一起加進來。 */
export const DEPLOYED_PATHS = [
  eventTokenPath,
  permissionTokenPath,
  presentationTokenPath,
  presentationMcpScriptPath,
  hookScriptPath,
  hookWrapperPath,
  codexFeatureMarkerPath,
  claudePermissionRespondPath,
  claudeHooksUpgradeMarkerPath,
] as const

export function integrationsDir(): string {
  const env = setupEnvironment()
  if (env.isPackaged()) {
    return path.join(env.resourcesPath(), 'integrations')
  }
  const dev = env.integrationsDir()
  if (!dev) throw new Error('The integrations folder location is not configured')
  return dev
}
