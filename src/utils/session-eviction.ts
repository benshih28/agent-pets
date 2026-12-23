import type { AgentSession } from '#shared/types/agent.ts'

/** 先淘汰 offline，再淘汰最久沒動靜的；平手時是最早加入（迭代順序最前）的那個。 */
export function evictionCandidate<T extends AgentSession>(sessions: Iterable<T>): T | undefined {
  let victim: T | undefined
  for (const session of sessions) {
    if (!victim || comesBefore(session, victim)) victim = session
  }
  return victim
}

function comesBefore(left: AgentSession, right: AgentSession): boolean {
  const offlineDelta = Number(left.state !== 'offline') - Number(right.state !== 'offline')
  return offlineDelta !== 0 ? offlineDelta < 0 : left.lastSeenAt < right.lastSeenAt
}
