import * as path from 'node:path'
import type { ProjectMcpInstallResult, ProjectMcpRemovalResult, ProjectMcpResultCode } from '#shared/types/project-mcp.ts'
import type { ResolvedAgentConfigDirs } from '../../agent-config-dirs.ts'

export const SERVER_NAME = 'agent-pets'

export interface ProjectMcpInstallOptions {
  nodeExecutable: string
  bridgePath: string
}

export class ProjectMcpConfigError extends Error {
  readonly code: ProjectMcpResultCode
  readonly manualSnippet?: string

  constructor(code: ProjectMcpResultCode, message: string, manualSnippet?: string) {
    super(message)
    this.code = code
    this.manualSnippet = manualSnippet
  }
}

export interface Outcome<Status> {
  status: Status
  code: ProjectMcpResultCode
  message: string
  manualSnippet?: string
}

/** `content` 有值代表要寫回這份新內容。 */
export type Plan<Status> = Outcome<Status> & { content?: string }

export interface ProjectConfigInput {
  filePath: string
  /** null：檔案不存在。 */
  content: string | null
  options: ProjectMcpInstallOptions
}

// 全部是純函式：讀寫檔只在 project-mcp-setup.ts。
export interface ProjectMcpClient {
  /** 相對於專案根目錄。 */
  configFile: readonly string[]
  detect(projectPath: string, userDirs: ResolvedAgentConfigDirs, exists: (target: string) => boolean): boolean
  manualSnippet(options: ProjectMcpInstallOptions): string
  inspect(input: ProjectConfigInput): Outcome<ProjectMcpInstallResult['status']>
  install(input: ProjectConfigInput, updateStale: boolean): Plan<ProjectMcpInstallResult['status']>
  remove(input: ProjectConfigInput): Plan<ProjectMcpRemovalResult['status']>
}

export function outcome<Status>(status: Status, code: ProjectMcpResultCode, message: string, manualSnippet?: string): Outcome<Status> {
  return { status, code, message, ...(manualSnippet ? { manualSnippet } : {}) }
}

export function mismatch(stale: boolean, snippet: string): Outcome<'stale' | 'conflict'> {
  return stale
    ? outcome('stale', 'stale_paths', 'The Agent Pets entry points at outdated paths; update it to the current ones.', snippet)
    : outcome('conflict', 'server_mismatch', 'A different agent-pets server exists and was left unchanged.', snippet)
}

export function nodeCommand(value: unknown): boolean {
  if (typeof value !== 'string') return false
  if (!path.posix.isAbsolute(value) && !path.win32.isAbsolute(value)) return false
  return /^node(\.exe)?$/i.test(path.win32.basename(value))
}

export function bridgeName(value: unknown): boolean {
  return typeof value === 'string' && /(^|[\\/])presentation-mcp\.mjs$/.test(value)
}
