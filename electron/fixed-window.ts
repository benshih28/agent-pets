/** 固定時間窗計數，O(1)。時鐘倒退也算新的一窗，不會因此一直擋住。 */
export function createFixedWindow(limit: number, windowMs: number) {
  let startedAt = Number.NEGATIVE_INFINITY
  let count = 0
  const expired = (now: number) => now - startedAt >= windowMs || now < startedAt
  return {
    expired,
    admit(now: number): boolean {
      if (expired(now)) {
        startedAt = now
        count = 0
      }
      if (count >= limit) return false
      count += 1
      return true
    },
  }
}

export type FixedWindow = ReturnType<typeof createFixedWindow>
