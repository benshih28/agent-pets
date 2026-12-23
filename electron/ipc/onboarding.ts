import type { OnboardingStore } from '../onboarding-state.ts'
import { isOnboardingAction } from '#shared/types/onboarding.ts'
import type { IpcGroupHandlers } from './register.ts'

export interface OnboardingIpcDependencies {
  store: Pick<OnboardingStore, 'get' | 'update'>
}

export function createOnboardingIpc(deps: OnboardingIpcDependencies): IpcGroupHandlers<'onboarding'> {
  return {
    getOnboardingState: () => {
      return deps.store.get()
    },

    updateOnboardingState: (_context, action) => {
      if (!isOnboardingAction(action)) return null
      try {
        return deps.store.update(action)
      } catch {
        return null
      }
    },
  }
}
