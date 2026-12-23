import type { GrowthService } from '../main/growth-service.ts'
import type { IpcGroupHandlers } from './register.ts'
import { DEFAULT_PET_ID, isValidPetId } from '#shared/utils/pet-id.ts'

export interface ProgressionIpcDependencies {
  growth: Pick<GrowthService, 'setActivePet' | 'insights' | 'achievementSnapshot'>
}

const isProgressionPetId = (value: unknown): value is string => isValidPetId(value, 128)

export function createProgressionIpc({ growth }: ProgressionIpcDependencies): IpcGroupHandlers<'progression'> {
  return {
    initializeProgression: (_context, petId) => {
      if (petId !== undefined && !isProgressionPetId(petId)) return null
      return growth.setActivePet(typeof petId === 'string' ? petId : DEFAULT_PET_ID)
    },

    setProgressionPet: (_context, petId) => {
      if (!isProgressionPetId(petId)) return null
      return growth.setActivePet(petId)
    },

    // Read-only: it can never grant XP; awards only originate from main-handled agent events.
    getProgressionInsights: (_context, petId) => {
      if (petId !== undefined && !isProgressionPetId(petId)) return null
      return growth.insights(petId)
    },

    initializeAchievements: (_context, petId) => {
      if (petId !== undefined && !isProgressionPetId(petId)) return null
      return growth.achievementSnapshot(petId)
    },
  }
}
