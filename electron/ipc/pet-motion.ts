import type { PetMotion } from '../main/pet-motion.ts'
import type { IpcGroupHandlers } from './register.ts'
import { finiteNumber } from '#shared/utils/number.ts'
import { asRecord } from '#shared/utils/value-guards.ts'

export type PetMotionIpcDependencies = Pick<PetMotion, 'startDrag' | 'endDrag' | 'hover' | 'walk'>

export function createPetMotionIpc(motion: PetMotionIpcDependencies): IpcGroupHandlers<'petMotion'> {
  return {
    startDrag: () => motion.startDrag(),
    notifyDragEnd: (_context, payload) => motion.endDrag(asRecord(payload)?.moved === true),
    notifyPetHover: () => motion.hover(),
    shimejiWalkStep: (_context, payload) => {
      const deltaX = finiteNumber(asRecord(payload)?.deltaX)
      if (deltaX !== null) motion.walk(deltaX)
    },
  }
}
