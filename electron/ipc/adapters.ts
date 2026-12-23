import { errorMessage } from '../error-message.ts'
import type { AgentAdapterRegistry } from '../agent-adapter.ts'
import { isAgentAdapterId } from '../agent-adapter.ts'
import type { IpcGroupHandlers } from './register.ts'
import type { InstallOutcome } from '#shared/types/agent-adapter.ts'

export interface AdapterIpcDependencies {
  adapters: Pick<AgentAdapterRegistry, 'listStatuses' | 'diagnose' | 'install' | 'uninstall'>
}

export function createAdapterIpc(deps: AdapterIpcDependencies): IpcGroupHandlers<'adapters'> {
  return {
    checkIntegration: async () => {
      return { adapters: await deps.adapters.listStatuses() }
    },

    diagnoseAdapter: async (_context, id) => {
      if (!isAgentAdapterId(id)) return { ok: false, error: 'Unsupported adapter' }
      const report = await deps.adapters.diagnose(id)
      return report ? { ok: true, report } : { ok: false, error: 'Adapter unavailable' }
    },

    installAdapter: async (_context, id) => {
      if (!isAgentAdapterId(id) || id === 'generic-http') {
        return { ok: false, error: 'Adapter is not installable' }
      }
      try {
        const detection = await deps.adapters.install(id)
        if (!detection) return { ok: false, error: 'Adapter unavailable' }
        const { outcome, ...status } = detection
        return { ok: true, status, ...(outcome ? { outcome } : {}) }
      } catch (error) {
        const outcome = (error as { installOutcome?: InstallOutcome } | null)?.installOutcome
        return {
          ok: false,
          error: errorMessage(error),
          ...(outcome ? { outcome } : {}),
        }
      }
    },

    uninstallAdapter: async (_context, id) => {
      if (!isAgentAdapterId(id) || id === 'generic-http') {
        return { ok: false, error: 'Adapter is not uninstallable' }
      }
      try {
        const status = await deps.adapters.uninstall(id)
        return status ? { ok: true, status } : { ok: false, error: 'Adapter unavailable' }
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    },
  }
}
