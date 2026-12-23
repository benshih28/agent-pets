import type { AchievementStore } from '../achievements.ts'
import type { ProgressionStore } from '../progression.ts'
import { createProgressionChangeGate, createVisibleSender } from '../ipc/progression-broadcast-gate.ts'
import { IPC } from '#shared/ipc/contract.ts'
import { broadcast, emit } from '../ipc/emit.ts'
import type { HistoryTokenUsageRecord } from '#shared/types/history.ts'
import type { AchievementSnapshot, AchievementUnlock } from '#shared/types/achievement.ts'
import type { AgentStatusEvent } from '#shared/types/agent.ts'
import type { ProgressionAwardEvent, ProgressionEventResult, ProgressionInsights, ProgressionSnapshot } from '#shared/types/progression.ts'
import type { GrowthResetResult } from '#shared/types/growth-maintenance.ts'
import { DEFAULT_PET_ID } from '#shared/utils/pet-id.ts'
import { DAY_MS } from '#shared/utils/time.ts'
import { isRewardableEvent, tokenLedgerCompactBefore } from '../achievements/rules.ts'
import type { HistoryStore } from '../history.ts'

// Init can fail transiently (antivirus/cloud-sync briefly holding the file); retry with backoff instead of silently disabling achievements.
export const ACHIEVEMENT_STORE_RETRY_DELAYS_MS = [3_000, 10_000, 30_000]
export const ACHIEVEMENT_PROGRESS_DEBOUNCE_MS = 1_000

export interface GrowthWindow {
  isDestroyed(): boolean
  isVisible(): boolean
  webContents: { send(channel: string, ...args: unknown[]): void }
}

export interface GrowthServiceDeps {
  history(): Pick<HistoryStore, 'getAchievementReconciledAt' | 'setAchievementReconciledAt' | 'getAchievementCompletedSessions'> | null
  notifyUnlock(unlock: AchievementUnlock): void
  getWindows(): ReadonlyArray<GrowthWindow | null>
  openProgressionStore(): ProgressionStore
  openAchievementStore(): AchievementStore
  achievementsEnabled(): boolean
  logError(message: string, error?: unknown): void
  logMain(level: 'error', channel: string, message: string, detail?: unknown): void
  now?: () => number
  setTimeout?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>
  clearTimeout?: (handle: ReturnType<typeof setTimeout>) => void
}

export interface GrowthService {
  progression(): ProgressionStore | null
  achievements(): AchievementStore | null
  achievementRetries(): number
  startProgression(): void
  startAchievements(): void
  handleEvent(event: AgentStatusEvent): void
  activePetId(): string
  setActivePet(petId: string): ProgressionSnapshot | null
  /** 省略寵物時取目前啟用的；儲存不可用時為 null。 */
  insights(petId?: string): ProgressionInsights | null
  achievementSnapshot(petId?: string): AchievementSnapshot | null
  /** 歷史匯出裡的成長區段：只含已解鎖的成就。 */
  exportSnapshot(petId: string): { progression: ProgressionSnapshot | null; achievements: Array<{ id: string; unlockedAt: number | null }> }
  syncLocalTokenUsage(records: readonly HistoryTokenUsageRecord[], retentionDays: number): void
  evaluateLocalTokens(): void
  reconcileFromHistory(): void
  resetGrowth(): GrowthResetResult
  broadcastProgression(): void
  broadcastAchievements(): void
  resyncProgression(window: GrowthWindow): void
  /** 釋放順序：progression close → 重試計時器 → achievement close。 */
  dispose(): void
}

export function createGrowthService(deps: GrowthServiceDeps): GrowthService {
  const now = deps.now ?? (() => Date.now())
  const schedule = deps.setTimeout ?? ((callback, delay) => setTimeout(callback, delay))
  const cancel = deps.clearTimeout ?? (handle => clearTimeout(handle))
  const progressionGate = createProgressionChangeGate()
  const progressionSender = createVisibleSender<GrowthWindow>()
  let progressionStore: ProgressionStore | null = null
  let achievementStore: AchievementStore | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryAttempt = 0
  let achievementProgressTimer: ReturnType<typeof setTimeout> | null = null
  let localTokenLedgerChanged = false

  function activePetId(): string {
    return progressionStore?.getActivePetId() ?? DEFAULT_PET_ID
  }

  function sendProgressionTo(window: GrowthWindow): void {
    const snapshot = progressionStore?.getSnapshot()
    if (snapshot) emit(window, IPC.progression.onProgressionUpdated, snapshot)
  }

  function resyncProgression(window: GrowthWindow): void {
    progressionSender.resync(window, sendProgressionTo)
  }

  function broadcastProgression(snapshot?: ProgressionSnapshot): void {
    const next = snapshot ?? progressionStore?.getSnapshot()
    if (!next) return
    progressionGate.record(next)
    for (const window of deps.getWindows()) {
      progressionSender.send(window, w => emit(w, IPC.progression.onProgressionUpdated, next))
    }
  }

  function broadcastProgressionIfChanged(snapshot: ProgressionSnapshot): void {
    if (!progressionGate.shouldBroadcast(snapshot)) return
    broadcastProgression(snapshot)
  }

  // Awards are already deduplicated by the ledger; the renderer derives toasts and level-ups from this, never XP itself.
  function broadcastProgressionAwards(result: ProgressionEventResult): void {
    if (result.awards.length === 0) return
    const payload: ProgressionAwardEvent = {
      petId: result.snapshot.petId,
      awards: result.awards.map(award => ({ ruleId: award.ruleId, amount: award.amount })),
      at: now(),
      levelBefore: result.levelBefore,
      levelAfter: result.snapshot.level,
      stageBefore: result.stageBefore,
      stageAfter: result.snapshot.evolutionStage,
    }
    broadcast(deps.getWindows(), IPC.progression.onProgressionAwarded, payload)
  }

  function achievementSnapshot(petId = activePetId()): AchievementSnapshot | null {
    return achievementStore?.getSnapshot(petId, progressionStore?.getSnapshot(petId)) ?? null
  }

  function insights(petId = activePetId()): ProgressionInsights | null {
    return progressionStore?.getInsights(petId) ?? null
  }

  function exportSnapshot(petId: string): ReturnType<GrowthService['exportSnapshot']> {
    const achievements = achievementSnapshot(petId)?.achievements ?? []
    return {
      progression: progressionStore?.getSnapshot(petId) ?? null,
      achievements: achievements.filter(item => item.unlocked).map(item => ({ id: item.id, unlockedAt: item.unlockedAt ?? null })),
    }
  }

  function broadcastAchievements(petId?: string): void {
    const snapshot = achievementSnapshot(petId)
    if (!snapshot) return
    broadcast(deps.getWindows(), IPC.progression.onAchievementsUpdated, snapshot)
  }

  function broadcastAchievementUnlock(unlock: AchievementUnlock): void {
    deps.notifyUnlock(unlock)
    broadcast(deps.getWindows(), IPC.progression.onAchievementUnlocked, unlock)
    // The gallery must stay scoped to the selected pet rather than jumping to the routed background pet.
    broadcastAchievements()
  }

  function logAchievementDiagnostic(label: string, error: unknown, extra?: unknown): void {
    deps.logMain('error', 'achievements', `[${label}] attempt=${retryAttempt}`, { error, extra })
  }

  function setActivePet(petId: string): ProgressionSnapshot | null {
    if (!progressionStore) return null
    const snapshot = progressionStore.setActivePet(petId)
    broadcastProgression(snapshot)
    broadcastAchievements(petId)
    return snapshot
  }

  function startProgression(): void {
    if (progressionStore) return
    try {
      progressionStore = deps.openProgressionStore()
    } catch (error) {
      // A missing SQLite runtime must not prevent the pet from starting; no in-memory fallback is presented as durable XP.
      deps.logError('Progression storage is unavailable', error)
      progressionStore = null
    }
  }

  function scheduleAchievementStoreRetry(): void {
    if (retryTimer) return
    const delay = ACHIEVEMENT_STORE_RETRY_DELAYS_MS[retryAttempt]
    if (delay === undefined) return
    retryAttempt += 1
    retryTimer = schedule(() => {
      retryTimer = null
      startAchievements()
    }, delay)
  }

  function startAchievements(): void {
    if (achievementStore) return
    try {
      achievementStore = deps.openAchievementStore()
      retryAttempt = 0
      if (retryTimer) {
        cancel(retryTimer)
        retryTimer = null
      }
      // A retry can succeed after the renderer's init call came back null; push the snapshot so the gallery recovers without a reload.
      broadcastAchievements()
      reconcileFromHistory()
    } catch (error) {
      // A broken achievement database must never prevent XP, permissions, history, or event ingest.
      deps.logError('Achievement storage is unavailable', error)
      logAchievementDiagnostic('init', error)
      achievementStore = null
      scheduleAchievementStoreRetry()
    }
  }

  function handleEvent(event: AgentStatusEvent): void {
    let progressionResult: ProgressionEventResult | undefined
    try {
      progressionResult = progressionStore?.handleEvent(event, event.routedPetId)
      if (progressionResult) {
        broadcastProgressionIfChanged(progressionResult.snapshot)
        broadcastProgressionAwards(progressionResult)
      }
    } catch (error) {
      deps.logError('Progression event handling failed', error)
    }
    try {
      // Heartbeat events carry no new fact: do not open the achievement transaction for them.
      if (
        deps.achievementsEnabled()
        && achievementStore
        && isRewardableEvent(event)
      ) {
        const routedPetId = event.routedPetId ?? progressionResult?.snapshot.petId ?? activePetId()
        const unlocks = achievementStore.recordEvent(event, routedPetId, progressionResult?.snapshot)
        unlocks.forEach(broadcastAchievementUnlock)
      }
    } catch (error) {
      deps.logError('Achievement event handling failed', error)
      logAchievementDiagnostic('recordEvent', error, event)
    }
  }

  // The ledger always updates so no token is lost while achievements are off; unlock evaluation runs only for the active pet when enabled.
  function syncLocalTokenUsage(records: readonly HistoryTokenUsageRecord[], retentionDays: number): void {
    const store = achievementStore
    if (!store) return
    try {
      // Ledger only: a first import arrives in many small batches, so unlock evaluation runs once per scan.
      const result = store.syncLocalTokenUsage(records, {
        compactBefore: tokenLedgerCompactBefore(now(), retentionDays),
      })
      if (result.changed) localTokenLedgerChanged = true
    } catch (error) {
      deps.logError('Achievement local token sync failed', error)
      logAchievementDiagnostic('local-token-sync', error)
    }
  }

  function evaluateLocalTokens(): void {
    if (!localTokenLedgerChanged) return
    localTokenLedgerChanged = false
    const store = achievementStore
    if (!store) return
    try {
      if (deps.achievementsEnabled()) {
        const petId = activePetId()
        const unlocks = store.evaluateTokenAchievements(petId, progressionStore?.getSnapshot(petId))
        unlocks.forEach(broadcastAchievementUnlock)
        if (unlocks.length > 0) return
      }
      if (!achievementProgressTimer) {
        achievementProgressTimer = schedule(() => {
          achievementProgressTimer = null
          broadcastAchievements()
        }, ACHIEVEMENT_PROGRESS_DEBOUNCE_MS)
        achievementProgressTimer.unref?.()
      }
    } catch (error) {
      deps.logError('Achievement local token evaluation failed', error)
      logAchievementDiagnostic('local-token-evaluate', error)
    }
  }

  function reconcileFromHistory(): void {
    const history = deps.history()
    if (!achievementStore || !history || !deps.achievementsEnabled()) return
    try {
      // Incremental: sessions since the last reconcile, minus one day of overlap for late-arriving events.
      const startedAt = now()
      const previous = history.getAchievementReconciledAt()
      // 重設成長資料之後只看重設時間以後的 session，否則歷史會把剛清掉的成就補回來。
      const since = Math.max(previous > 0 ? previous - DAY_MS : 0, achievementStore.getGrowthResetAt())
      const unlocks = achievementStore.reconcileCompletedSessions(
        history.getAchievementCompletedSessions(since),
        petId => progressionStore?.getSnapshot(petId),
      )
      history.setAchievementReconciledAt(startedAt)
      unlocks.forEach(broadcastAchievementUnlock)
    } catch (error) {
      deps.logError('Achievement history reconciliation failed', error)
      logAchievementDiagnostic('history-reconcile', error)
    }
  }

  // 進度與成就是兩個檔案、SQLite 沒有跨檔交易：成就端先 BEGIN IMMEDIATE 並刪完，在提交前呼叫進度端重設（自成交易先提交）；
  // 進度端丟錯就讓成就端回復。唯一的縫隙是進度端提交後成就端 COMMIT 失敗，此時回報 failed，重設可重複執行。
  // 重設時間寫在成就資料庫內、同一個交易提交，之後 reconcile／本機 token 同步都以它為下限。
  function resetGrowth(): GrowthResetResult {
    const progression = progressionStore
    const achievements = achievementStore
    // 成就資料庫暫時開不起來時不做半套：重設時間存在那裡，缺它就補不了防回灌保護。
    if (!progression || !achievements) return { ok: false, error: 'unavailable' }
    const cutoff = now()
    try {
      achievements.resetGrowth(cutoff, () => { progression.resetGrowth() })
    } catch (error) {
      deps.logError('Growth reset failed', error)
      logAchievementDiagnostic('growth-reset', error)
      return { ok: false, error: 'failed' }
    }
    localTokenLedgerChanged = false
    if (achievementProgressTimer) cancel(achievementProgressTimer)
    achievementProgressTimer = null
    try { deps.history()?.setAchievementReconciledAt(cutoff) } catch (error) { deps.logError('Growth reset marker failed', error) }
    broadcastProgression()
    broadcastAchievements()
    return { ok: true }
  }

  function dispose(): void {
    progressionStore?.close()
    progressionStore = null
    if (retryTimer) cancel(retryTimer)
    retryTimer = null
    if (achievementProgressTimer) cancel(achievementProgressTimer)
    achievementProgressTimer = null
    achievementStore?.close()
    achievementStore = null
  }

  return {
    progression: () => progressionStore,
    achievements: () => achievementStore,
    achievementRetries: () => retryAttempt,
    startProgression,
    startAchievements,
    handleEvent,
    activePetId,
    setActivePet,
    insights,
    achievementSnapshot,
    exportSnapshot,
    syncLocalTokenUsage,
    evaluateLocalTokens,
    reconcileFromHistory,
    resetGrowth,
    broadcastProgression,
    broadcastAchievements: () => broadcastAchievements(),
    resyncProgression,
    dispose,
  }
}
