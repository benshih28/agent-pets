import type { PermissionBroker } from '../permission-broker.ts'
import type { PermissionAuditEntry } from '#shared/types/permission.ts'
import type { IpcGroupHandlers } from './register.ts'
import { isRecord } from '#shared/utils/value-guards.ts'

export interface PermissionIpcDependencies {
  getPermissionBroker(): Pick<PermissionBroker, 'listRequests' | 'decide'> | null
  reportShown(requestId: string | null): void
  /** Already reduced to the fields the UI may show. */
  listAudit(limit: number): PermissionAuditEntry[]
  clearAudit(): void
}

const AUDIT_LIST_LIMIT = 50

export function createPermissionIpc(deps: PermissionIpcDependencies): IpcGroupHandlers<'permission'> {
  return {
    initializePermissionRequests: () => {
      return deps.getPermissionBroker()?.listRequests() ?? []
    },

    decidePermission: async ({ sender }, payload) => {
      if (
        !isRecord(payload)
        || typeof payload.requestId !== 'string'
        || (payload.decision !== 'allow_once' && payload.decision !== 'deny')
      ) {
        return { ok: false, error: 'invalid_decision' }
      }
      const broker = deps.getPermissionBroker()
      if (!broker) return { ok: false, error: 'not_found' }
      return broker.decide(payload.requestId, payload.decision, sender === 'panel' ? 'panel' : 'bubble')
    },

    reportShownPermission: (_context, requestId) => {
      deps.reportShown(typeof requestId === 'string' ? requestId : null)
    },

    listPermissionAudit: () => {
      return deps.listAudit(AUDIT_LIST_LIMIT)
    },

    clearPermissionAudit: () => {
      deps.clearAudit()
      return { ok: true }
    },
  }
}
