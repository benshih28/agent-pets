import { errorMessage } from './error-message.ts'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { pidTimestampTemporaryPath, writeFileAtomicSync } from './storage/atomic-file-write.ts'
import {
  addLocalExcludes,
  findGitLocation,
  readTrackedPaths,
  toPosixRelative,
} from './git-tracking.ts'
import type {
  ProjectMcpClientId,
  ProjectMcpInstallResult,
  ProjectMcpPlan,
  ProjectMcpPlanClient,
  ProjectMcpRemovalResult,
  ProjectMcpRemovalSummary,
  ProjectMcpSetupSummary,
} from '#shared/types/project-mcp.ts'
import { PROJECT_MCP_CLIENTS } from '#shared/types/project-mcp.ts'
import { currentAgentConfigDirs } from './agent-config-dirs.ts'
import { claudeMcpClient } from './integrations/project-mcp/claude.ts'
import {
  ProjectMcpConfigError,
  type Plan,
  type ProjectConfigInput,
  type ProjectMcpClient,
  type ProjectMcpInstallOptions,
} from './integrations/project-mcp/client.ts'
import { codexMcpClient } from './integrations/project-mcp/codex.ts'
import { openCodeMcpClient } from './integrations/project-mcp/opencode.ts'

export type { ProjectMcpInstallOptions }

const MAX_CONFIG_BYTES = 1024 * 1024

const CLIENTS = {
  codex: codexMcpClient,
  claude: claudeMcpClient,
  opencode: openCodeMcpClient,
} as const satisfies Record<ProjectMcpClientId, ProjectMcpClient>

export interface ProjectMcpSelection {
  updateStale?: boolean
  clients?: ProjectMcpClientId[]
  /** Adds the written files to .git/info/exclude so the local paths they contain are never committed. */
  localOnly?: boolean
}

function isAbsoluteFile(value: string): boolean {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 1_024
    && path.isAbsolute(value)
    && !/[\u0000\r\n]/.test(value)
}

function canonicalProjectPath(projectPath: string): string {
  if (typeof projectPath !== 'string' || !path.isAbsolute(projectPath)) {
    throw new Error('Project path must be absolute')
  }

  const stat = fs.lstatSync(projectPath)
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Project path must be a regular directory')
  }

  const canonical = fs.realpathSync(projectPath)
  if (path.parse(canonical).root === canonical) {
    throw new Error('Project path cannot be a filesystem root')
  }
  return canonical
}

function ensureSafeDirectory(directoryPath: string): void {
  if (fs.existsSync(directoryPath)) {
    const stat = fs.lstatSync(directoryPath)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`Refusing to use an unsafe directory: ${directoryPath}`)
    }
    return
  }
  fs.mkdirSync(directoryPath, { recursive: true })
}

function readBoundedText(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null
  const stat = fs.lstatSync(filePath)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new ProjectMcpConfigError('unsafe_file', `Configuration file is not a regular file: ${filePath}`)
  }
  if (stat.size > MAX_CONFIG_BYTES) {
    throw new ProjectMcpConfigError(
      'too_large',
      `Configuration file is ${stat.size} bytes, above the ${MAX_CONFIG_BYTES} byte limit: ${filePath}`,
    )
  }
  return fs.readFileSync(filePath, 'utf8')
}

function writeTextAtomic(filePath: string, content: string): void {
  ensureSafeDirectory(path.dirname(filePath))
  // Project config files are often shared with teammates: keep an existing file's mode.
  let mode = 0o644
  if (fs.existsSync(filePath)) {
    const stat = fs.lstatSync(filePath)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Refusing to replace an unsafe configuration file: ${filePath}`)
    }
    mode = stat.mode & 0o777
  }
  writeFileAtomicSync(filePath, content, { temporaryPath: pidTimestampTemporaryPath(filePath), mode, enforceMode: true })
}

function configPath(projectPath: string, client: ProjectMcpClientId): string {
  return path.join(projectPath, ...CLIENTS[client].configFile)
}

function readInput(projectPath: string, client: ProjectMcpClientId, options: ProjectMcpInstallOptions): ProjectConfigInput {
  const filePath = configPath(projectPath, client)
  return { filePath, content: readBoundedText(filePath), options }
}

// 唯一的寫入點：純函式決定新內容，有給內容才寫。
function apply<Status>(filePath: string, { content, ...result }: Plan<Status>) {
  if (content !== undefined) writeTextAtomic(filePath, content)
  return result
}

function inspectClient(
  projectPath: string,
  client: ProjectMcpClientId,
  options: ProjectMcpInstallOptions,
): ProjectMcpInstallResult {
  const input = readInput(projectPath, client, options)
  return { client, configPath: input.filePath, ...CLIENTS[client].inspect(input) }
}

function errorResult(
  client: ProjectMcpClientId,
  filePath: string,
  error: unknown,
  options: ProjectMcpInstallOptions,
): ProjectMcpInstallResult {
  if (error instanceof ProjectMcpConfigError) {
    return { client, status: 'error', configPath: filePath, code: error.code, message: error.message, ...(error.manualSnippet ? { manualSnippet: error.manualSnippet } : {}) }
  }
  const message = errorMessage(error)
  return {
    client,
    status: 'error',
    configPath: filePath,
    code: 'write_failed',
    message,
    manualSnippet: CLIENTS[client].manualSnippet(options),
  }
}

function assertOptions(options: ProjectMcpInstallOptions, action: 'setup' | 'removal'): void {
  if (!isAbsoluteFile(options.nodeExecutable) || !isAbsoluteFile(options.bridgePath)) {
    throw new Error(action === 'setup'
      ? 'MCP setup requires absolute Node.js and bridge paths'
      : 'MCP removal requires absolute Node.js and bridge paths')
  }
}

export function inspectProjectMcp(
  projectPath: string,
  options: ProjectMcpInstallOptions,
): ProjectMcpSetupSummary {
  assertOptions(options, 'setup')

  const canonicalPath = canonicalProjectPath(projectPath)
  const results = PROJECT_MCP_CLIENTS.map((client): ProjectMcpInstallResult => {
    try {
      return inspectClient(canonicalPath, client, options)
    } catch (error) {
      return errorResult(client, configPath(canonicalPath, client), error, options)
    }
  })

  return {
    ok: results.every(result => result.status === 'already_configured'),
    projectPath: canonicalPath,
    results,
  }
}

export function removeProjectMcp(
  projectPath: string,
  options: ProjectMcpInstallOptions,
): ProjectMcpRemovalSummary {
  assertOptions(options, 'removal')

  const canonicalPath = canonicalProjectPath(projectPath)
  const results = PROJECT_MCP_CLIENTS.map((client): ProjectMcpRemovalResult => {
    try {
      const input = readInput(canonicalPath, client, options)
      return { client, configPath: input.filePath, ...apply(input.filePath, CLIENTS[client].remove(input)) }
    } catch (error) {
      const failed = errorResult(client, configPath(canonicalPath, client), error, options)
      return { client, status: 'error', configPath: failed.configPath, code: failed.code, message: failed.message }
    }
  })

  return {
    ok: results.every(result => result.status === 'removed' || result.status === 'already_absent'),
    projectPath: canonicalPath,
    results,
  }
}

function selectedClients(selection?: ProjectMcpSelection): ProjectMcpClientId[] {
  const requested = selection?.clients
  if (!requested) return [...PROJECT_MCP_CLIENTS]
  return PROJECT_MCP_CLIENTS.filter(client => requested.includes(client))
}

export function installProjectMcp(
  projectPath: string,
  options: ProjectMcpInstallOptions,
  selection?: ProjectMcpSelection,
): ProjectMcpSetupSummary {
  assertOptions(options, 'setup')

  const canonicalPath = canonicalProjectPath(projectPath)
  const clients = selectedClients(selection)
  if (clients.length === 0) throw new Error('Select at least one MCP client')

  const results = clients.map((client): ProjectMcpInstallResult => {
    try {
      const input = readInput(canonicalPath, client, options)
      const plan = CLIENTS[client].install(input, selection?.updateStale === true)
      return { client, configPath: input.filePath, ...apply(input.filePath, plan) }
    } catch (error) {
      return errorResult(client, configPath(canonicalPath, client), error, options)
    }
  })

  const summary: ProjectMcpSetupSummary = {
    ok: results.every(result => result.status === 'installed' || result.status === 'already_configured'),
    projectPath: canonicalPath,
    results,
  }

  if (selection?.localOnly) {
    const location = findGitLocation(canonicalPath)
    if (location?.outside) {
      summary.warnings = ['git_outside_project']
    } else if (location) {
      const tracked = readTrackedPaths(location)
      const relativePaths = results
        .filter(result => result.status === 'installed' || result.status === 'already_configured')
        .map(result => toPosixRelative(canonicalPath, result.configPath))
      const trackedFiles = relativePaths.filter(relative => tracked?.has(relative))
      const excludable = relativePaths.filter(relative => !tracked?.has(relative))
      try {
        summary.excluded = addLocalExcludes(location, excludable)
      } catch {
        summary.warnings = ['exclude_write_failed']
      }
      if (trackedFiles.length > 0) summary.trackedFiles = trackedFiles
    }
  }
  return summary
}

// The user-level folders follow CLAUDE_CONFIG_DIR／CODEX_HOME／XDG_CONFIG_HOME; the project-level ones do not.
export function planProjectMcp(
  projectPath: string,
  options: ProjectMcpInstallOptions,
  homeDirectory: string = os.homedir(),
): ProjectMcpPlan {
  assertOptions(options, 'setup')
  const canonicalPath = canonicalProjectPath(projectPath)
  const location = findGitLocation(canonicalPath)
  const tracked = location ? readTrackedPaths(location) : null
  const userDirs = currentAgentConfigDirs({ homeDir: homeDirectory })

  const clients = PROJECT_MCP_CLIENTS.map((client): ProjectMcpPlanClient => {
    const filePath = configPath(canonicalPath, client)
    const relativePath = toPosixRelative(canonicalPath, filePath)
    const base = {
      client,
      configPath: filePath,
      relativePath,
      exists: fs.existsSync(filePath),
      gitTracked: location && tracked ? tracked.has(relativePath) : null,
      suggested: CLIENTS[client].detect(canonicalPath, userDirs, target => fs.existsSync(target)),
      preview: CLIENTS[client].manualSnippet(options),
    }
    try {
      const current = inspectClient(canonicalPath, client, options)
      return { ...base, status: current.status as ProjectMcpPlanClient['status'], code: current.code }
    } catch (error) {
      const failed = errorResult(client, filePath, error, options)
      return { ...base, status: 'error', code: failed.code, message: failed.message }
    }
  })

  return { ok: true, projectPath: canonicalPath, isGitRepo: location !== null, clients }
}
