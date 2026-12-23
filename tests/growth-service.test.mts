import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import {
  ACHIEVEMENT_PROGRESS_DEBOUNCE_MS,
  ACHIEVEMENT_STORE_RETRY_DELAYS_MS,
  createGrowthService,
  type GrowthWindow,
} from '../electron/main/growth-service.ts'
import { IPC } from '#shared/ipc/contract.ts'
import type { AchievementStore } from '../electron/achievements.ts'
import type { HistoryStore } from '../electron/history.ts'
import type { ProgressionStore } from '../electron/progression.ts'
import type { AgentStatusEvent } from '#shared/types/agent.ts'
import type { ProgressionAward, ProgressionSnapshot } from '#shared/types/progression.ts'
import { makeAgentStatusEvent } from './support/agent-status-event.mts'
import { fakeService } from './support/fake-service.mts'

const snapshot = (xp: number): ProgressionSnapshot => ({
  petId: 'pet-a', totalXp: xp, level: 1, xpIntoLevel: xp, xpToNext: 10, evolutionStage: 'egg',
  currentStreak: 0, longestStreak: 0, updatedAt: 1,
})

function fakeWindow(sent: Array<[string, unknown]>, visible = true): GrowthWindow {
  return {
    isDestroyed: () => false,
    isVisible: () => visible,
    webContents: { send: (channel: string, payload?: unknown) => { sent.push([channel, payload]) } },
  }
}

function setup(t: TestContext, options: { failOpens?: number; enabled?: boolean; progressionXp?: number; hiddenWindow?: boolean } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const calls: string[] = []
  const sent: Array<[string, unknown]> = []
  const logged: string[] = []
  let failOpens = options.failOpens ?? 0
  let enabled = options.enabled ?? true
  let xp = options.progressionXp ?? 1
  let awards: ProgressionAward[] = []
  let ledgerChanged = true
  const unlocks: unknown[] = []
  let views: unknown[] = []
  const notified: unknown[] = []
  const achievement = fakeService<AchievementStore>({
    recordEvent: () => { calls.push('recordEvent'); return unlocks },
    getSnapshot: () => ({ snap: true, achievements: views }),
    syncLocalTokenUsage: () => { calls.push('sync'); return { changed: ledgerChanged } },
    evaluateTokenAchievements: () => { calls.push('evaluate'); return unlocks },
    reconcileCompletedSessions: () => { calls.push('reconcile'); return [] },
    getGrowthResetAt: () => 0,
    close: () => calls.push('achievement.close'),
  })
  const progression = fakeService<ProgressionStore>({
    getActivePetId: () => 'pet-a',
    getSnapshot: () => snapshot(xp),
    setActivePet: () => snapshot(xp),
    handleEvent: () => { calls.push('handleEvent'); return { snapshot: awards.length ? { ...snapshot(xp), level: 2, evolutionStage: 'baby' as const } : snapshot(xp), awards, levelBefore: 1, stageBefore: 'egg' } },
    close: () => calls.push('progression.close'),
  })
  const history = fakeService<HistoryStore>({
      getAchievementReconciledAt: () => 0,
      getAchievementCompletedSessions: () => [],
      setAchievementReconciledAt: () => { calls.push('reconciledAt') },
    })
  const hiddenSent: Array<[string, unknown]> = []
  const hiddenWindow = options.hiddenWindow ? fakeWindow(hiddenSent, false) : undefined
  const windows = [fakeWindow(sent), hiddenWindow ?? null]
  const service = createGrowthService({
    history: () => history,
    notifyUnlock: unlock => { notified.push(unlock) },
    getWindows: () => windows,
    openProgressionStore: () => progression,
    openAchievementStore: () => {
      calls.push('open')
      if (failOpens > 0) { failOpens -= 1; throw new Error('locked') }
      return achievement
    },
    achievementsEnabled: () => enabled,
    logError: message => { logged.push(message) },
    logMain: (_level, _channel, message) => { logged.push(message) },
  })
  return {
    service, calls, sent, logged, unlocks, notified, hiddenSent, hiddenWindow,
    setAchievements: (v: unknown[]) => { views = v },
    setEnabled: (v: boolean) => { enabled = v },
    setXp: (v: number) => { xp = v },
    setAwards: (v: ProgressionAward[]) => { awards = v },
    setLedgerChanged: (v: boolean) => { ledgerChanged = v },
  }
}

const eventOf = (over: Partial<AgentStatusEvent> = {}): AgentStatusEvent => makeAgentStatusEvent(over.state ?? 'thinking', over)

test('achievement init retries with 3s/10s/30s backoff and stops at the cap', t => {
  const h = setup(t, { failOpens: 99 })
  h.service.startAchievements()
  assert.equal(h.calls.filter(c => c === 'open').length, 1)
  let opens = 1
  for (const delay of ACHIEVEMENT_STORE_RETRY_DELAYS_MS) {
    t.mock.timers.tick(delay - 1)
    assert.equal(h.calls.filter(c => c === 'open').length, opens)
    t.mock.timers.tick(1)
    opens += 1
    assert.equal(h.calls.filter(c => c === 'open').length, opens)
  }
  t.mock.timers.tick(10 * 60_000)
  assert.equal(h.calls.filter(c => c === 'open').length, opens)
  assert.equal(h.service.achievementRetries(), ACHIEVEMENT_STORE_RETRY_DELAYS_MS.length)
})

test('a successful retry clears the timer, pushes a snapshot and reconciles history', t => {
  const h = setup(t, { failOpens: 1 })
  h.service.startProgression()
  h.service.startAchievements()
  assert.equal(h.service.achievementRetries(), 1)
  t.mock.timers.tick(ACHIEVEMENT_STORE_RETRY_DELAYS_MS[0])
  assert.ok(h.service.achievements())
  assert.equal(h.service.achievementRetries(), 0)
  assert.ok(h.sent.some(([channel]) => channel.includes('chievements')))
  assert.ok(h.calls.includes('reconcile'))
})

test('event hot path only records success or token-usage events while enabled', t => {
  const h = setup(t)
  h.service.startProgression()
  h.service.startAchievements()
  h.calls.length = 0
  h.service.handleEvent(eventOf())
  assert.deepEqual(h.calls, ['handleEvent'])
  h.service.handleEvent(eventOf({ state: 'success' }))
  h.service.handleEvent(eventOf({ tokenUsage: { input: 1, output: 0, quality: 'exact' } }))
  assert.equal(h.calls.filter(c => c === 'recordEvent').length, 2)
  h.setEnabled(false)
  h.service.handleEvent(eventOf({ state: 'success' }))
  assert.equal(h.calls.filter(c => c === 'recordEvent').length, 2)
})

test('an unchanged progression snapshot is not broadcast again', t => {
  const h = setup(t)
  h.service.startProgression()
  h.service.handleEvent(eventOf())
  const count = h.sent.length
  assert.equal(count, 1)
  h.service.handleEvent(eventOf())
  assert.equal(h.sent.length, count)
  h.setXp(5)
  h.service.handleEvent(eventOf())
  assert.equal(h.sent.length, count + 1)
})

test('local token ledger updates while disabled but only evaluates when enabled, once per scan', t => {
  const h = setup(t, { enabled: false })
  h.service.startProgression()
  h.service.startAchievements()
  h.calls.length = 0
  h.service.syncLocalTokenUsage([], 30)
  h.service.syncLocalTokenUsage([], 30)
  h.service.evaluateLocalTokens()
  h.service.evaluateLocalTokens()
  assert.equal(h.calls.filter(c => c === 'sync').length, 2)
  assert.equal(h.calls.includes('evaluate'), false)
  h.setEnabled(true)
  h.service.syncLocalTokenUsage([], 30)
  h.service.syncLocalTokenUsage([], 30)
  h.service.evaluateLocalTokens()
  h.service.evaluateLocalTokens()
  assert.equal(h.calls.filter(c => c === 'evaluate').length, 1)
})

test('progress broadcast is debounced and dispose cancels it', t => {
  const h = setup(t)
  h.service.startProgression()
  h.service.startAchievements()
  h.sent.length = 0
  h.service.syncLocalTokenUsage([], 30)
  h.service.evaluateLocalTokens()
  h.service.syncLocalTokenUsage([], 30)
  h.service.evaluateLocalTokens()
  t.mock.timers.tick(ACHIEVEMENT_PROGRESS_DEBOUNCE_MS)
  assert.equal(h.sent.length, 1)

  h.service.syncLocalTokenUsage([], 30)
  h.service.evaluateLocalTokens()
  h.service.dispose()
  h.sent.length = 0
  t.mock.timers.tick(ACHIEVEMENT_PROGRESS_DEBOUNCE_MS * 2)
  assert.equal(h.sent.length, 0)
})

test('dispose releases progression, retry timer and achievement store in order', t => {
  const h = setup(t, { failOpens: 1 })
  h.service.startProgression()
  h.service.startAchievements()
  h.service.dispose()
  h.calls.length = 0
  t.mock.timers.tick(60_000)
  assert.equal(h.calls.includes('open'), false)
})

test('dispose closes both stores in order and is idempotent', t => {
  const g = setup(t)
  g.service.startProgression()
  g.service.startAchievements()
  g.calls.length = 0
  g.service.dispose()
  g.service.dispose()
  assert.deepEqual(g.calls, ['progression.close', 'achievement.close'])
  assert.equal(g.service.progression(), null)
  assert.equal(g.service.achievements(), null)
})

test('a window hidden during a broadcast gets exactly one resync on show', t => {
  const h = setup(t, { hiddenWindow: true })
  h.service.startProgression()
  h.service.broadcastProgression()
  assert.equal(h.hiddenSent.length, 0)
  h.service.resyncProgression(h.hiddenWindow!)
  assert.equal(h.hiddenSent.length, 1)
  h.service.resyncProgression(h.hiddenWindow!)
  assert.equal(h.hiddenSent.length, 1)
})

test('granted awards are broadcast with level and stage transitions; an empty result sends nothing', t => {
  const h = setup(t)
  h.service.startProgression()
  h.service.handleEvent(eventOf())
  assert.equal(h.sent.filter(([channel]) => channel === IPC.progression.onProgressionAwarded.channel).length, 0)

  // 以變數傳入以保留額外欄位 extra：驗證 ledger 的其他欄位不會送出去。
  const award = { ruleId: 'task-success', amount: 3, extra: 'dropped' }
  h.setAwards([award])
  h.service.handleEvent(eventOf())
  const awarded = h.sent.filter(([channel]) => channel === IPC.progression.onProgressionAwarded.channel)
  assert.equal(awarded.length, 1)
  const payload = awarded[0][1] as Record<string, unknown>
  assert.deepEqual(payload.awards, [{ ruleId: 'task-success', amount: 3 }])
  assert.deepEqual(
    { petId: payload.petId, levelBefore: payload.levelBefore, levelAfter: payload.levelAfter, stageBefore: payload.stageBefore, stageAfter: payload.stageAfter },
    { petId: 'pet-a', levelBefore: 1, levelAfter: 2, stageBefore: 'egg', stageAfter: 'baby' },
  )
})

test('export snapshot keeps only unlocked achievements and survives missing stores', t => {
  const h = setup(t)
  assert.deepEqual(h.service.exportSnapshot('pet-a'), { progression: null, achievements: [] })
  assert.equal(h.service.insights(), null)
  assert.equal(h.service.achievementSnapshot(), null)
  h.setAchievements([{ id: 'first', unlocked: true, unlockedAt: 5 }, { id: 'undated', unlocked: true }, { id: 'locked', unlocked: false }])
  h.service.startProgression()
  h.service.startAchievements()
  assert.deepEqual(h.service.exportSnapshot('pet-a'), {
    progression: snapshot(1),
    achievements: [{ id: 'first', unlockedAt: 5 }, { id: 'undated', unlockedAt: null }],
  })
})
