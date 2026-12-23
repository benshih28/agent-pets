import { onMounted, ref } from 'vue'
import type { PermissionAuditEntry } from '#shared/types/permission.ts'
import { backend } from '#src/backend.ts'

/** 權限稽核紀錄的讀取與清除，最新的排在前面。 */
export function usePermissionAudit() {
  const auditEntries = ref<PermissionAuditEntry[]>([])
  const confirmClearAudit = ref(false)

  async function loadAudit(): Promise<void> {
    try {
      auditEntries.value = (await backend()?.listPermissionAudit() ?? []).slice().reverse()
    } catch {
      auditEntries.value = []
    }
  }

  async function clearAudit(): Promise<void> {
    confirmClearAudit.value = false
    try { await backend()?.clearPermissionAudit() } catch { /* nothing to clear */ }
    await loadAudit()
  }

  onMounted(() => { void loadAudit() })

  return { auditEntries, confirmClearAudit, clearAudit }
}
