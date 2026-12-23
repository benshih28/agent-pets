import { errorMessage } from '../error-message.ts'
import type { ProjectMcpService } from '../project-mcp-service.ts'
import type { ProjectMcpApplyRequest, ProjectMcpClientId } from '#shared/types/project-mcp.ts'
import type { AppLocale } from '#shared/types/locale.ts'
import { PROJECT_MCP_CLIENTS } from '#shared/types/project-mcp.ts'
import type { PathPicker } from './path-picker.ts'
import type { IpcGroupHandlers } from './register.ts'
import { asRecord } from '#shared/utils/value-guards.ts'

export interface ProjectMcpIpcDependencies {
  paths: PathPicker
  projects: ProjectMcpService
  locale(): AppLocale
}

function parseApplyRequest(value: unknown): ProjectMcpApplyRequest | null {
  const raw = asRecord(value)
  if (!raw) return null
  if (typeof raw.projectPath !== 'string' || raw.projectPath.length === 0 || raw.projectPath.length > 4_096) return null
  if (typeof raw.localOnly !== 'boolean') return null
  if (!Array.isArray(raw.clients) || raw.clients.length === 0 || raw.clients.length > PROJECT_MCP_CLIENTS.length) return null
  const clients = raw.clients.filter((client): client is ProjectMcpClientId => (
    typeof client === 'string' && (PROJECT_MCP_CLIENTS as readonly string[]).includes(client)
  ))
  if (clients.length !== raw.clients.length) return null
  if (raw.updateStale !== undefined && typeof raw.updateStale !== 'boolean') return null
  return {
    projectPath: raw.projectPath,
    clients: [...new Set(clients)],
    localOnly: raw.localOnly,
    updateStale: raw.updateStale === true,
  }
}

export function createProjectMcpIpc({ paths, projects, locale }: ProjectMcpIpcDependencies): IpcGroupHandlers<'projectMcp'> {
  return {
    setupProjectMcp: async () => {
      const english = locale() === 'en-US'
      const picked = await paths.open({
        title: english ? 'Set up Agent Pets MCP for a project' : '為專案設定 Agent Pets MCP',
        message: english ? 'Choose a local project folder' : '選擇本機專案資料夾',
        properties: ['openDirectory', 'createDirectory'],
      })
      switch (picked.status) {
        case 'cancelled': return { ok: false, cancelled: true }
        case 'no_window': return { ok: false, error: 'No settings window is available' }
        case 'busy': return { ok: false, error: 'Another dialog is already open' }
        case 'failed': return { ok: false, error: errorMessage(picked.error) }
        case 'picked': return projects.plan(picked.path)
      }
    },

    applyProjectMcp: (_context, request) => {
      const parsed = parseApplyRequest(request)
      return parsed ? projects.apply(parsed) : { ok: false, results: [], error: 'Invalid project MCP request' }
    },

    listProjectMcp: () => projects.list(),

    removeProjectMcp: (_context, projectPath) => projects.remove(typeof projectPath === 'string' ? projectPath : ''),

    forgetProjectMcp: (_context, projectPath) => (
      typeof projectPath === 'string' ? projects.forget(projectPath) : { ok: false, removed: false }
    ),
  }
}
