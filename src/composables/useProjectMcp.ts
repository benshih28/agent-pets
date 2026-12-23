import { onMounted, ref } from 'vue'
import type {
  ProjectMcpClientId,
  ProjectMcpPlan,
  ProjectMcpPlanClient,
  ProjectMcpProjectRecord,
  ProjectMcpRemovalStatus,
  ProjectMcpSetupSummary,
} from '#shared/types/project-mcp.ts'
import { backend } from '#src/backend.ts'
import { useBusyTask } from '#src/composables/useBusyTask.ts'
import { t, translateBackendError } from '#src/i18n.ts'

function removalSummaryLabel(statuses: ProjectMcpRemovalStatus[]): string {
  return statuses.includes('conflict') ? t('mcpEntryChanged') : t('mcpRemoveFailed')
}

export function isSelectable(item: ProjectMcpPlanClient): boolean {
  return item.status === 'not_configured'
}

export function useProjectMcp() {
  const projects = ref<ProjectMcpProjectRecord[]>([])
  const listError = ref('')
  const registryRecovered = ref(false)
  const listing = useBusyTask(false)

  const refreshProjects = (): Promise<void> => listing.run(true, async () => {
    listError.value = ''
    const result = await backend()?.listProjectMcp()
    if (!result?.ok) {
      listError.value = translateBackendError(result?.error || t('mcpListFailed'))
      return
    }
    projects.value = result.projects
    registryRecovered.value = result.recovered === true
  }, () => { listError.value = t('mcpListFailed') })

  const setup = useBusyTask(false)
  const setupResult = ref<ProjectMcpSetupSummary | null>(null)
  const setupError = ref('')
  const phase = ref<'list' | 'review'>('list')
  const plan = ref<ProjectMcpPlan | null>(null)
  const selected = ref<ProjectMcpClientId[]>([])
  const localOnly = ref(true)

  const setupFailed = () => { setupError.value = t('mcpSetupFailed') }

  const chooseProject = (): Promise<void> => setup.run(true, async () => {
    setupError.value = ''
    setupResult.value = null
    const result = await backend()?.setupProjectMcp()
    if (result?.cancelled) return
    if (!result?.ok || !result.clients) {
      setupError.value = translateBackendError(result?.error || t('mcpSetupFailed'))
      return
    }
    plan.value = result
    selected.value = result.clients
      .filter(item => item.suggested && isSelectable(item))
      .map(item => item.client)
    localOnly.value = true
    phase.value = 'review'
  }, setupFailed)

  function cancelReview(): void {
    phase.value = 'list'
    plan.value = null
  }

  function applySetup(): Promise<void> {
    const current = plan.value
    if (!current?.projectPath || selected.value.length === 0) return Promise.resolve()
    const projectPath = current.projectPath
    return setup.run(true, async () => {
      setupError.value = ''
      const result = await backend()?.applyProjectMcp({
        projectPath,
        clients: [...selected.value],
        localOnly: localOnly.value,
      })
      if (!result) {
        setupFailed()
        return
      }
      setupResult.value = result
      phase.value = 'list'
      plan.value = null
      await refreshProjects()
    }, setupFailed)
  }

  function toggleClient(client: ProjectMcpClientId, checked: boolean): void {
    selected.value = checked
      ? [...new Set([...selected.value, client])]
      : selected.value.filter(item => item !== client)
  }

  const repair = useBusyTask('')

  // Customized entries are never touched; the main process decides what counts as "ours".
  const updateStaleClient = (project: ProjectMcpProjectRecord, client: ProjectMcpClientId): Promise<void> =>
    repair.run(`${project.projectPath}:${client}`, async () => {
      listError.value = ''
      const result = await backend()?.applyProjectMcp({
        projectPath: project.projectPath,
        clients: [client],
        localOnly: false,
        updateStale: true,
      })
      if (!result?.ok) listError.value = translateBackendError(result?.error || t('mcpSetupFailed'))
      await refreshProjects()
    }, () => { listError.value = t('mcpSetupFailed') })

  const removal = useBusyTask<string | null>(null)
  const removeFailed = () => { listError.value = t('mcpRemoveFailed') }

  const removeProject = (project: ProjectMcpProjectRecord): Promise<void> =>
    removal.run(project.projectPath, async () => {
      listError.value = ''
      const result = await backend()?.removeProjectMcp(project.projectPath)
      if (!result?.ok) {
        listError.value = translateBackendError(
          result?.error || removalSummaryLabel(result?.results.map(item => item.status) ?? []),
        )
      }
      await refreshProjects()
    }, removeFailed)

  const forgetProject = (project: ProjectMcpProjectRecord): Promise<void> =>
    removal.run(project.projectPath, async () => {
      listError.value = ''
      const result = await backend()?.forgetProjectMcp(project.projectPath)
      if (result && !result.ok) listError.value = translateBackendError(result.error || t('mcpRemoveFailed'))
      await refreshProjects()
    }, removeFailed)

  onMounted(() => {
    void refreshProjects()
  })

  return {
    projects, listError, registryRecovered, loadingProjects: listing.busy, refreshProjects,
    settingUp: setup.busy, setupResult, setupError, phase, plan, selected, localOnly,
    chooseProject, cancelReview, applySetup, toggleClient,
    repairingClient: repair.busy, updateStaleClient,
    removingProject: removal.busy, removeProject, forgetProject,
  }
}
