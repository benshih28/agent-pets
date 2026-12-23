import type { PluginInstallPlan } from '#shared/types/plugin.ts'
import { permissionUnitsInDisplayOrder } from '#shared/utils/plugin-permission-units.ts'

export type PermissionGroupId = 'network' | 'data' | 'display'
export type PermissionRisk = 'high' | 'medium' | 'low'

export interface PermissionEntry {
  unit: string
  kind: string
  detail: string
  group: PermissionGroupId
  risk: PermissionRisk
  /** false 時畫面要顯示「未知權限」而不是內部代碼。 */
  known: boolean
}

export interface PermissionGroup {
  id: PermissionGroupId
  risk: PermissionRisk
  entries: PermissionEntry[]
}

const RISK_ORDER: Record<PermissionRisk, number> = { high: 3, medium: 2, low: 1 }
const GROUP_ORDER: PermissionGroupId[] = ['network', 'data', 'display']
// 先查完整單位（例如 localPorts:list），再查種類（例如 network:<host> 的 network）。
const PERMISSION_UNIT_CLASSES: ReadonlyMap<string, { group: PermissionGroupId; risk: PermissionRisk }> = new Map([
  ['network', { group: 'network', risk: 'high' }],
  ['links', { group: 'network', risk: 'high' }],
  ['secrets', { group: 'data', risk: 'high' }],
  ['localPorts:list', { group: 'data', risk: 'high' }],
  ['localPorts:openInBrowser', { group: 'data', risk: 'medium' }],
  ['localPorts:terminate', { group: 'data', risk: 'high' }],
  ['storage', { group: 'data', risk: 'medium' }],
  ['schedule', { group: 'data', risk: 'medium' }],
  ['agentStatus', { group: 'data', risk: 'medium' }],
  ['usage', { group: 'data', risk: 'medium' }],
  ['quota', { group: 'data', risk: 'medium' }],
  ['turns', { group: 'data', risk: 'medium' }],
  ['skills', { group: 'data', risk: 'high' }],
])
const KNOWN_CONTRIBUTIONS = new Set(['feed', 'reaction', 'panelView', 'commands', 'tray', 'badge', 'eventSource'])

export function parsePermissionUnit(unit: string): PermissionEntry {
  const separator = unit.indexOf(':')
  const kind = separator < 0 ? unit : unit.slice(0, separator)
  const detail = separator < 0 ? '' : unit.slice(separator + 1)
  const entry = (group: PermissionGroupId, risk: PermissionRisk, known = true): PermissionEntry => ({
    unit, kind, detail, group, risk, known,
  })
  const known = PERMISSION_UNIT_CLASSES.get(unit) ?? PERMISSION_UNIT_CLASSES.get(kind)
  if (known) return entry(known.group, known.risk)
  if (kind === 'contributes') {
    if (detail === 'panelThemeFonts') return entry('display', 'medium')
    const name = /^(?:skins|panelThemes):[1-9]\d*$/.test(detail) ? detail.slice(0, detail.indexOf(':')) : detail
    if (name === 'skins' || name === 'panelThemes' || KNOWN_CONTRIBUTIONS.has(name)) return entry('display', 'low')
  }
  // 不認得的單位一律當成高風險資料類，避免新權限被悄悄降級顯示。
  return entry('data', 'high', false)
}

// 畫面用顯示順序；授權與重新同意仍由主行程的 grantedPermissionUnits() 判定。
export function permissionUnitsOfPlan(plan: Pick<PluginInstallPlan, 'permissions' | 'contributes'>): string[] {
  return permissionUnitsInDisplayOrder(plan)
}

export function groupPermissionUnits(units: readonly string[]): PermissionGroup[] {
  const groups = new Map<PermissionGroupId, PermissionGroup>()
  for (const unit of units) {
    const entry = parsePermissionUnit(unit)
    const group = groups.get(entry.group) ?? { id: entry.group, risk: entry.risk, entries: [] }
    group.entries.push(entry)
    if (RISK_ORDER[entry.risk] > RISK_ORDER[group.risk]) group.risk = entry.risk
    groups.set(entry.group, group)
  }
  for (const group of groups.values()) {
    group.entries.sort((left, right) => RISK_ORDER[right.risk] - RISK_ORDER[left.risk])
  }
  return GROUP_ORDER.flatMap(id => groups.get(id) ?? [])
}

export type InstallAcknowledgementReason =
  | 'signature-key-changed'
  | 'signature-removed'
  | 'added-network'
  | 'added-secrets'
  | 'added-terminate'
  | 'data-egress'

// 只會讓流程更嚴格：主行程仍照原本的 requiresReconsent / requiresSignatureConfirmation 驗證。
export function installAcknowledgementReasons(
  plan: Pick<PluginInstallPlan, 'kind' | 'signatureChange' | 'requiresSignatureConfirmation' | 'addedPermissions' | 'requiresReconsent' | 'dataEgress'> | null,
): InstallAcknowledgementReason[] {
  if (!plan || plan.kind === 'incompatible') return []
  const reasons: InstallAcknowledgementReason[] = []
  if (plan.signatureChange === 'key-changed') reasons.push('signature-key-changed')
  if (plan.signatureChange === 'signed-to-unsigned') reasons.push('signature-removed')
  if (plan.requiresSignatureConfirmation && reasons.length === 0) reasons.push('signature-key-changed')
  if (plan.requiresReconsent) {
    if (plan.addedPermissions.some(unit => unit.startsWith('network:') || unit.startsWith('links:'))) reasons.push('added-network')
    if (plan.addedPermissions.some(unit => unit.startsWith('secrets:'))) reasons.push('added-secrets')
  }
  // 新安裝沒有舊授權，addedPermissions 就是全部權限，所以首次安裝也會要求勾選。
  if (plan.addedPermissions.includes('localPorts:terminate')) reasons.push('added-terminate')
  if (plan.dataEgress) reasons.push('data-egress')
  return reasons
}

export function shouldFocusCancelOnInstall(plan: Parameters<typeof installAcknowledgementReasons>[0]): boolean {
  return installAcknowledgementReasons(plan).length > 0
}
