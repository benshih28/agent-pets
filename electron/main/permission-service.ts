import type { Server } from 'node:http'
import type { PowerMonitor } from 'electron'
import { familySourceSet } from '#shared/types/agent.ts'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import type { PermissionAuditEntry, PermissionRequestView } from '#shared/types/permission.ts'
import { CLAUDE_ANSWERABLE_GRACE_MS } from '../claude-permission-notice.ts'
import { createPermissionAdapterServer } from '../permission-adapter-server.ts'
import { PermissionAdapterRelay } from '../permission/relay.ts'
import { PERMISSION_ADAPTER_SOURCES } from '../permission/wire.ts'
import { appendPermissionAudit, clearPermissionAudit, readPermissionAudit, trimPermissionAuditOnStartup } from '../permission-audit.ts'
import { PermissionBroker } from '../permission-broker.ts'
import { attachHotkeyInfo, PermissionHotkeys, type ShortcutPort } from '../permission-hotkeys.ts'
import { closeServer, type LocalServers } from './local-servers.ts'

const CLAUDE_SOURCES = familySourceSet('claude')

export interface PermissionServiceDeps {
  auditPath(): string
  legacyAuditPath(): string
  servers: Pick<LocalServers, 'listen'>
  platform: NodeJS.Platform
  shortcuts: ShortcutPort
  /** globalShortcut 在 app ready 之前不能使用。 */
  isAppReady(): boolean
  powerMonitor: Pick<PowerMonitor, 'on' | 'removeListener'>
  preferences(): DesktopPreferences
  isPetVisible(): boolean
  /** 有待處理的請求時寵物必須完整可操作。 */
  expandPet(): void
  onRequestsChanged(requests: readonly PermissionRequestView[]): void
  onAttentionToggled(): void
  broadcast(requests: PermissionRequestView[]): void
  /** hook 看不到偏好設定，所以同意與否與等待秒數寫成檔案；null 表示關閉。 */
  syncClaudeOptIn(waitSeconds: number | null): void
  logWarn(message: string): void
}

/** 權限請求：代理來源、本機伺服器、熱鍵、稽核紀錄與「在這裡回答 Claude」的開關。 */
export interface PermissionService {
  start(token: string): void
  broker(): PermissionBroker | null
  hasActiveRequests(): boolean
  /** 最近一次畫面同步時還有請求。 */
  hasAttention(): boolean
  /** 同步畫面、通知圖示與熱鍵；同一輪事件裡的變更會先全部套用。 */
  scheduleSync(): void
  /** 寵物泡泡回報使用者正看得到、且可以按的請求；熱鍵只替這一筆註冊。 */
  reportShown(requestId: string | null): void
  isClaudeRespondEnabled(): boolean
  applyClaudeRespond(preferences: DesktopPreferences): void
  hasRecentRequest(source: string, sessionId: string): boolean
  listAudit(limit: number): PermissionAuditEntry[]
  clearAudit(): void
  /** 結束第一段：撤下所有請求；伺服器還開著，等待中的 hook 才收得到回覆。 */
  shutdown(): void
  close(): void
}

export function createPermissionService(deps: PermissionServiceDeps): PermissionService {
  let broker: PermissionBroker | null = null
  let relay: PermissionAdapterRelay | null = null
  let server: Server | null = null
  let requestCount = 0
  let shownRequestId: string | null = null
  // 快取：權限伺服器每個請求都要查，不能每次讀偏好（或系統登入項目）。
  let claudeRespondEnabled = false
  const hotkeys = new PermissionHotkeys({
    platform: deps.platform,
    shortcuts: deps.shortcuts,
    decide: (requestId, decision) => { void broker?.decide(requestId, decision, 'hotkey') },
  })
  const cancelOnLock = () => cancelAll('system_lock')
  const cancelOnSuspend = () => cancelAll('system_suspend')

  function cancelAll(reason: Parameters<PermissionBroker['resolveExternally']>[1], matches: (adapterId: string) => boolean = () => true): void {
    for (const request of broker?.listRequests() ?? []) {
      if (matches(request.adapterId)) broker?.resolveExternally(request.requestId, reason)
    }
  }

  function sync(): void {
    const listed = broker?.listRequests() ?? []
    if (listed.length > 0) deps.expandPet()
    const toggled = (requestCount > 0) !== (listed.length > 0)
    requestCount = listed.length
    if (toggled) deps.onAttentionToggled()
    deps.onRequestsChanged(listed)
    const hotkeyInfo = deps.isAppReady()
      ? hotkeys.sync(listed[0], deps.preferences().permissionBubbleEnabled && deps.isPetVisible() && listed[0]?.requestId === shownRequestId)
      : null
    deps.broadcast(attachHotkeyInfo(listed, hotkeyInfo))
  }

  function scheduleSync(): void {
    queueMicrotask(sync)
  }

  function reportShown(requestId: string | null): void {
    if (requestId === shownRequestId) return
    shownRequestId = requestId
    scheduleSync()
  }

  function start(token: string): void {
    if (broker) return
    trimPermissionAuditOnStartup(deps.auditPath(), deps.legacyAuditPath())
    const nextRelay = new PermissionAdapterRelay()
    const nextBroker = new PermissionBroker({
      onChanged: scheduleSync,
      onAudit: record => {
        try {
          appendPermissionAudit(deps.auditPath(), record)
        } catch (error) {
          console.error('Failed to persist permission audit record', error)
        }
      },
    })
    for (const source of PERMISSION_ADAPTER_SOURCES) nextBroker.registerAdapter(nextRelay.createPort(source))
    server = createPermissionAdapterServer({
      token,
      broker: nextBroker,
      relay: nextRelay,
      isSourceEnabled: source => !CLAUDE_SOURCES.has(source) || claudeRespondEnabled,
    })
    deps.servers.listen('permission', server, 'Permission adapter')
    relay = nextRelay
    broker = nextBroker
    deps.powerMonitor.on('lock-screen', cancelOnLock)
    deps.powerMonitor.on('suspend', cancelOnSuspend)
  }

  function applyClaudeRespond(preferences: DesktopPreferences): void {
    claudeRespondEnabled = preferences.claudePermissionRespondEnabled
    try {
      deps.syncClaudeOptIn(claudeRespondEnabled ? preferences.claudePermissionWaitSeconds : null)
    } catch (error) {
      deps.logWarn(`Claude permission opt-in file sync failed: ${(error as NodeJS.ErrnoException)?.code ?? 'unknown'}`)
    }
    // Turning the feature off takes pending requests down: their hooks get 410 and leave the decision to Claude Code's own prompt.
    if (!claudeRespondEnabled) cancelAll('adapter_disconnected', adapterId => CLAUDE_SOURCES.has(adapterId))
  }

  function listAudit(limit: number): PermissionAuditEntry[] {
    return readPermissionAudit(deps.auditPath(), limit).flatMap(record => (
      typeof record.action === 'string' && record.risk ? [{
        resolvedAt: record.resolvedAt,
        agentId: record.agentId,
        action: record.action,
        risk: record.risk,
        status: record.status,
        ...(record.decidedBy ? { decidedBy: record.decidedBy } : {}),
        terminalReason: record.terminalReason,
      }] : []
    ))
  }

  function close(): void {
    if (deps.isAppReady()) hotkeys.clear()
    if (!relay) return
    deps.powerMonitor.removeListener('lock-screen', cancelOnLock)
    deps.powerMonitor.removeListener('suspend', cancelOnSuspend)
    relay.shutdown()
    relay = null
    broker = null
    server = closeServer(server)
  }

  return {
    start,
    broker: () => broker,
    hasActiveRequests: () => broker?.hasActiveRequests() ?? false,
    hasAttention: () => requestCount > 0,
    scheduleSync,
    reportShown,
    isClaudeRespondEnabled: () => claudeRespondEnabled,
    applyClaudeRespond,
    hasRecentRequest: (source, sessionId) => broker?.hasRecentRequestForSession(source, sessionId, CLAUDE_ANSWERABLE_GRACE_MS) ?? false,
    listAudit,
    clearAudit: () => clearPermissionAudit(deps.auditPath()),
    shutdown: () => broker?.shutdown(),
    close,
  }
}
