import { errorMessage } from './error-message.ts'
import type { ProjectMcpRegistryStore } from './project-mcp-registry.ts'
import type {
  installProjectMcp,
  planProjectMcp,
  ProjectMcpInstallOptions,
  removeProjectMcp,
} from './project-mcp-setup.ts'
import type {
  ProjectMcpApplyRequest,
  ProjectMcpPlan,
  ProjectMcpRegistrySnapshot,
  ProjectMcpRemovalSummary,
  ProjectMcpSetupSummary,
} from '#shared/types/project-mcp.ts'

export interface ProjectMcpServiceDeps {
  registry: ProjectMcpRegistryStore
  ensureScript(): void
  /** 寫設定檔時必須找得到 Node，只讀狀態則允許退回預設路徑。 */
  installOptions(write: boolean): ProjectMcpInstallOptions
  /** 會讀寫使用者專案設定檔的三個操作。 */
  setup: {
    plan: typeof planProjectMcp
    install: typeof installProjectMcp
    remove: typeof removeProjectMcp
  }
}

const MAX_REMEMBERED_PICKS = 16

/** 專案 MCP 設定：準備橋接腳本、規劃、套用、登記的順序由這裡保證，呼叫端只給資料夾。 */
export interface ProjectMcpService {
  /** 只能傳使用者在原生對話框選的資料夾：回傳的路徑之後才能 apply。 */
  plan(pickedPath: string): ProjectMcpPlan
  apply(request: ProjectMcpApplyRequest): ProjectMcpSetupSummary
  list(): ProjectMcpRegistrySnapshot
  remove(projectPath: string): ProjectMcpRemovalSummary
  forget(projectPath: string): { ok: boolean; removed: boolean; error?: string }
}

export function createProjectMcpService({ registry, ensureScript, installOptions, setup }: ProjectMcpServiceDeps): ProjectMcpService {
  // The renderer may only apply to folders the user picked in the native dialog during this run
  // (or that are already tracked); it can never name an arbitrary path to write into.
  const pickedProjects: string[] = []
  const rememberPick = (projectPath: string) => {
    const index = pickedProjects.indexOf(projectPath)
    if (index >= 0) pickedProjects.splice(index, 1)
    pickedProjects.push(projectPath)
    if (pickedProjects.length > MAX_REMEMBERED_PICKS) pickedProjects.shift()
  }

  // 設定檔指向橋接腳本，所以任何讀寫之前腳本都要先就位。
  function prepare(write: boolean): ProjectMcpInstallOptions {
    ensureScript()
    return installOptions(write)
  }

  return {
    plan: pickedPath => {
      try {
        const options = prepare(false)
        const plan = setup.plan(pickedPath, options)
        if (plan.projectPath) rememberPick(plan.projectPath)
        return plan
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    },

    apply: ({ projectPath, clients, localOnly, updateStale }) => {
      try {
        const known = pickedProjects.includes(projectPath) || registry.has(projectPath)
        if (!known) return { ok: false, results: [], error: 'Project folder was not chosen in this session' }
        ensureScript()
        const alreadyTracked = registry.has(projectPath)
        // Track first: if the registry cannot be written nothing has been changed yet.
        if (!alreadyTracked) registry.register(projectPath)
        let summary: ProjectMcpSetupSummary
        try {
          summary = setup.install(projectPath, installOptions(true), { clients, localOnly, updateStale })
        } catch (error) {
          if (!alreadyTracked) registry.forget(projectPath)
          throw error
        }
        const configured = summary.results.some(item => item.status === 'installed' || item.status === 'already_configured')
        if (summary.projectPath) {
          if (!configured && !alreadyTracked) registry.forget(projectPath)
          else if (summary.projectPath !== projectPath) {
            registry.forget(projectPath)
            registry.register(summary.projectPath)
          } else if (alreadyTracked) registry.register(summary.projectPath)
        }
        return summary
      } catch (error) {
        return { ok: false, results: [], error: errorMessage(error) }
      }
    },

    list: () => {
      try {
        return registry.list(prepare(false))
      } catch (error) {
        return { ok: false, projects: [], error: errorMessage(error) }
      }
    },

    remove: projectPath => {
      try {
        // Removal, like apply, may only act on folders that are already tracked.
        if (!registry.has(projectPath)) {
          return { ok: false, projectPath, results: [], error: 'Project folder is not tracked' }
        }
        const options = prepare(false)
        const summary = setup.remove(projectPath, options)
        if (summary.ok) registry.forget(summary.projectPath)
        return summary
      } catch (error) {
        return { ok: false, projectPath, results: [], error: errorMessage(error) }
      }
    },

    forget: projectPath => {
      try {
        return { ok: true, removed: registry.forget(projectPath) }
      } catch (error) {
        return { ok: false, removed: false, error: errorMessage(error) }
      }
    },
  }
}
