import { isAgentState, type AgentSource, type AgentState, type AgentStatusEvent, isRunningState } from '#shared/types/agent.ts'
import {
  ACTIVE_CODING_INTERVAL_MS,
  ACTIVE_CODING_MAX_POINTS_PER_SESSION,
  XP_POLICY_VERSION,
  XP_RULES,
} from '#shared/types/progression.ts'
import { previousLocalDate } from '#shared/utils/local-date.ts'
import { sessionScopes } from '#shared/utils/session-key.ts'

// history 的 session 活躍時長也用這個值截斷間隔，兩邊算出的時間才對得上。
export const MAX_ACTIVE_GAP_MS = 5 * 60 * 1000
const MAX_SESSION_KEY_LENGTH = 600

export interface SessionActivity {
  activeMs: number
  awardedPoints: number
  lastState: AgentState
  lastSeenAt: number
}

export interface StreakState {
  currentStreak: number
  lastActiveLocalDate?: string
}

/** 一筆待寫入的 XP；`key` 在同一隻寵物內最多入帳一次。 */
export interface AwardFact {
  ruleId: string
  key: string
  amount: number
  eventId?: string
  metadata?: Record<string, unknown>
}

export function activitySessionKeys(event: AgentStatusEvent, petId: string): string[] {
  return sessionScopes(event.sessionId, event.projectId || petId, petId)
    .map(scope => `${event.source}:${event.sessionId}:${scope}:${petId}`.slice(0, MAX_SESSION_KEY_LENGTH))
}

export function completionSessionKeys(event: AgentStatusEvent): string[] {
  return sessionScopes(event.sessionId, event.projectId ?? 'unbound', 'unbound')
    .map(scope => `${event.source}:${event.sessionId}:${scope}`.slice(0, MAX_SESSION_KEY_LENGTH))
}

export function advanceActivity(previous: SessionActivity | null, state: unknown, occurredAt: number): SessionActivity {
  let activeMs = previous?.activeMs ?? 0
  if (previous && occurredAt > previous.lastSeenAt && isRunningState(previous.lastState)) {
    activeMs += Math.min(occurredAt - previous.lastSeenAt, MAX_ACTIVE_GAP_MS)
  }
  return {
    activeMs,
    awardedPoints: previous?.awardedPoints ?? 0,
    lastState: isAgentState(state) ? state : 'idle',
    lastSeenAt: previous ? Math.max(previous.lastSeenAt, occurredAt) : occurredAt,
  }
}

/** 第 i 個完整活躍區間入帳一次；只回傳尚未反映在 `awardedPoints` 的區間。 */
export function activeTimeAwards(sessionKey: string, activity: SessionActivity): AwardFact[] {
  const amount = XP_RULES.activeCodingThirtyMinutes
  const intervals = Math.min(
    ACTIVE_CODING_MAX_POINTS_PER_SESSION / amount,
    Math.floor(activity.activeMs / ACTIVE_CODING_INTERVAL_MS),
  )
  const awards: AwardFact[] = []
  for (let interval = Math.floor(activity.awardedPoints / amount) + 1; interval <= intervals; interval += 1) {
    awards.push({
      ruleId: `${XP_POLICY_VERSION}.active-time`,
      key: `active:${sessionKey}:${interval}`,
      amount,
      metadata: { interval },
    })
  }
  return awards
}

export function completionAwards(sessionKey: string, date: string, source: AgentSource): AwardFact[] {
  return [
    {
      ruleId: `${XP_POLICY_VERSION}.session-completed`,
      key: `completed:${sessionKey}`,
      amount: XP_RULES.sessionCompleted,
      eventId: source,
    },
    {
      ruleId: `${XP_POLICY_VERSION}.first-completion-of-day`,
      key: `first-completion:${date}`,
      amount: XP_RULES.firstCompletionOfDay,
      eventId: source,
      metadata: { date },
    },
  ]
}

/** 回傳 null 代表 streak 不變；較早日期的遲到事件仍給 XP，但不能回推 streak。 */
export function advanceStreak(
  previous: StreakState,
  date: string,
  source: AgentSource,
): { currentStreak: number; lastActiveLocalDate: string; award: AwardFact | null } | null {
  if (previous.lastActiveLocalDate && date <= previous.lastActiveLocalDate) return null
  const continued = previous.lastActiveLocalDate === previousLocalDate(date)
  return {
    currentStreak: continued ? previous.currentStreak + 1 : 1,
    lastActiveLocalDate: date,
    award: continued
      ? {
          ruleId: `${XP_POLICY_VERSION}.daily-streak`,
          key: `streak:${date}`,
          amount: XP_RULES.dailyStreak,
          eventId: source,
          metadata: { date },
        }
      : null,
  }
}

export function lastSevenLocalDates(today: string, localDate: (timestamp: number) => string): string[] {
  return Array.from({ length: 7 }, (_, index) => {
    const date = new Date(`${today}T12:00:00`)
    date.setDate(date.getDate() - index)
    return localDate(date.getTime())
  })
}

export function averageDailyXp(activeDays: number, weekTotal: number): number | null {
  return activeDays >= 3 ? Math.round((weekTotal / 7) * 10) / 10 : null
}
