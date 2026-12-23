import type { ProcessTarget, ReadProcessIdentity } from './types.ts'

export const POSIX_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C', LANG: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }

// 比對與 kill 之間仍有空檔：只用在沒有能綁定程序的機制時。
export function recheckTarget(
  readIdentity: ReadProcessIdentity,
  kill: (pid: number, signal: NodeJS.Signals) => void,
  pid: number,
  startedAt: number,
): ProcessTarget {
  return {
    async signal(force) {
      if (await readIdentity(pid) !== startedAt) return 'gone'
      try { kill(pid, force ? 'SIGKILL' : 'SIGTERM') } catch {}
      return 'sent'
    },
    close() {},
  }
}
