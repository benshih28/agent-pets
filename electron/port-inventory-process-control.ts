import { portPlatform } from './port-inventory/platforms.ts'
import type { ProcessControlDependencies, ProcessTarget } from './port-inventory/types.ts'

export type { ProcessTarget }

export interface ProcessControl {
  /** 指定要結束的程序（pid 加啟動時間）；程序是否真的結束要用 isAlive 判斷。 */
  target(pid: number, startedAt: number): ProcessTarget
  isAlive(pid: number): boolean
}

function isSignalablePid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 1
}

const NO_TARGET: ProcessTarget = { signal: async () => 'gone', close() {} }

export function createProcessControl(deps: ProcessControlDependencies = {}): ProcessControl {
  const platform = portPlatform(deps.platform ?? process.platform)
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals | 0) => { process.kill(pid, signal) })
  return {
    target(pid, startedAt) {
      if (!platform || !isSignalablePid(pid) || !Number.isSafeInteger(startedAt)) return NO_TARGET
      return platform.processTarget({ ...deps, kill }, pid, startedAt)
    },
    isAlive(pid) {
      if (!isSignalablePid(pid)) return false
      try {
        kill(pid, 0)
        return true
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM'
      }
    },
  }
}
