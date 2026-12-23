import assert from 'node:assert/strict'
import test from 'node:test'
import { IPC } from '#shared/ipc/contract.ts'
import { createProgressionIpc } from '../electron/ipc/progression.ts'
import { createGrowthService } from '../electron/main/growth-service.ts'
import type { ProgressionStore } from '../electron/progression.ts'
import type { AchievementStore } from '../electron/achievements.ts'
import type { AchievementSnapshot } from '#shared/types/achievement.ts'
import type { ProgressionInsights, ProgressionSnapshot } from '#shared/types/progression.ts'
import { fakeService } from './support/fake-service.mts'
import { createFakeIpcMain } from './support/fake-ipc.mts'
import { registerIpc } from '../electron/ipc/register.ts'
import { ipcWindows, trustedIpcEvent } from './support/ipc-harness.mts'

function progressionSnapshot(petId: string): ProgressionSnapshot {
  return { petId, totalXp: 0, level: 1, xpIntoLevel: 0, xpToNext: 100, evolutionStage: 'egg', currentStreak: 0, longestStreak: 0, updatedAt: 0 }
}

function progressionInsights(petId: string): ProgressionInsights {
  return { petId, localDate: '2026-01-01', todayXp: 0, firstCompletionClaimed: false, recent: [], averageDailyXp: null, generatedAt: 0 }
}

function achievementSnapshot(petId: string): AchievementSnapshot {
  return { schemaVersion: 1, generatedAt: 0, petId, totalUnlocked: 0, achievements: [] }
}

test('progression IPC registration delegates validation and pet-scoped snapshots', async () => {
  const { ipcMain, handlers } = createFakeIpcMain()
  const selectedPets: string[] = []
  const achievementSnapshots: string[] = []
  const growth = createGrowthService({
    history: () => null,
    notifyUnlock: () => {},
    getWindows: () => [],
    openProgressionStore: () => fakeService<ProgressionStore>({
      getActivePetId: () => 'pet-active',
      getInsights: progressionInsights,
      getSnapshot: progressionSnapshot,
      setActivePet: (petId: string) => { selectedPets.push(petId); return progressionSnapshot(petId) },
    }),
    openAchievementStore: () => fakeService<AchievementStore>({
      getSnapshot: (petId: string) => { achievementSnapshots.push(petId); return achievementSnapshot(petId) },
      getGrowthResetAt: () => 0,
    }),
    achievementsEnabled: () => false,
    logError: () => {},
    logMain: () => {},
  })
  growth.startProgression()
  growth.startAchievements()
  selectedPets.length = 0
  achievementSnapshots.length = 0
  registerIpc(ipcMain, ipcWindows, { progression: createProgressionIpc({ growth }) })
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)?.(trustedIpcEvent(channel), ...args)

  assert.deepEqual([...handlers.keys()], [
    IPC.progression.initializeProgression.channel,
    IPC.progression.setProgressionPet.channel,
    IPC.progression.getProgressionInsights.channel,
    IPC.progression.initializeAchievements.channel,
  ])
  assert.deepEqual(await invoke(IPC.progression.initializeProgression.channel), progressionSnapshot('aang-airbender'))
  assert.equal(await invoke(IPC.progression.initializeProgression.channel, 'not a pet'), null)
  assert.deepEqual(await invoke(IPC.progression.setProgressionPet.channel, 'pet-next'), progressionSnapshot('pet-next'))
  assert.deepEqual(await invoke(IPC.progression.getProgressionInsights.channel), progressionInsights('pet-active'))
  assert.deepEqual(await invoke(IPC.progression.getProgressionInsights.channel, 'pet-other'), progressionInsights('pet-other'))
  assert.equal(await invoke(IPC.progression.getProgressionInsights.channel, '../bad'), null)
  assert.deepEqual(await invoke(IPC.progression.initializeAchievements.channel), achievementSnapshot('pet-active'))
  assert.deepEqual(await invoke(IPC.progression.initializeAchievements.channel, 'in valid'), null)
  assert.deepEqual(selectedPets, ['aang-airbender', 'pet-next'])
  // setActivePet 也會推播成就，所以每次選寵物各查一次。
  assert.deepEqual(achievementSnapshots, ['aang-airbender', 'pet-next', 'pet-active'])
})
