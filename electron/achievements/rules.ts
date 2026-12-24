import { DAY_MS } from '#shared/utils/time.ts'
import { LOCAL_USAGE_ADAPTER_IDS, LOCAL_USAGE_SOURCES, type AgentStatusEvent, isIntegrationTestEvent } from '#shared/types/agent.ts'
import { DEFAULT_PET_ID } from '#shared/utils/pet-id.ts'
import { sessionScopes } from '#shared/utils/session-key.ts'
import type { ProgressionSnapshot } from '#shared/types/progression.ts'
import {
  ACHIEVEMENT_DEFINITIONS,
  type AchievementEvaluation,
  type AchievementEvaluationContext,
  type AchievementId,
  type AchievementTokenQuality,
  type AchievementUnlock,
  type AchievementView,
} from '#shared/types/achievement.ts'
import { isProjectId } from '#shared/types/id-patterns.ts'
import { MAX_TOKEN_COUNT } from '../event-normalizer.ts'
import { hexDigest, petIdOr, replaceControlChars } from '../safe-values.ts'
import { asInteger } from '../storage/sqlite.ts'

export interface AchievementCompletedSessionFact {
  petId: string
  source: string
  sessionId: string
  projectId?: string
  adapterId: string
  completedAt: number
}

export interface LocalTokenUsageFact {
  adapterId: string
  sourceEventId: string
  occurredAt: number
  input?: number
  output?: number
}

export interface LocalTokenSyncOptions {
  /** The scanner never re-presents older records, so their dedupe rows can be dropped; the running total keeps their tokens. */
  compactBefore: number
}

export interface LocalTokenSyncResult {
  changed: boolean
}

export interface Calendar {
  localDate: (timestamp: number) => string
  localHour: (timestamp: number) => number
}

export interface CompletionFact {
  /** 可能的鍵，見 sessionScopes。 */
  sessionKeys: readonly string[]
  petId: string
  localDate: string
  adapterId: string
  completedAt: number
}

export interface TokenFact {
  key: string
  petId: string
  adapterId: string
  occurredAt: number
  input: number
  output: number
  quality: Exclude<AchievementTokenQuality, 'none'>
}

interface LocalUsageFact {
  key: string
  adapterId: string
  occurredAt: number
  total: number
}

export interface AchievementCounts {
  completedSessions: number
  completedSessionsToday: number
  tokenRows: number
  tokenEstimated: number
  petTokens: number
  localTokens: number
  adapterCount: number
  activeDays: number
}

const ADAPTER_ID = /^[A-Za-z0-9._-]{1,128}$/
const MAX_EVENT_ID_LENGTH = 256
const KEY_LENGTH = 48
const DEFINITION_BY_ID: ReadonlyMap<string, (typeof ACHIEVEMENT_DEFINITIONS)[number]> =
  new Map(ACHIEVEMENT_DEFINITIONS.map(definition => [definition.id, definition]))

export function safePetId(value: unknown): string {
  return petIdOr(value, DEFAULT_PET_ID)
}

function safeAdapterId(value: unknown): string {
  return typeof value === 'string' && ADAPTER_ID.test(value) ? value : 'unknown'
}

function safeEventId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null
  return replaceControlChars(value, '').slice(0, MAX_EVENT_ID_LENGTH) || null
}

function safeToken(value: unknown): number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
    && value <= MAX_TOKEN_COUNT
    ? value
    : 0
}

function safeQuality(value: unknown): TokenFact['quality'] | null {
  return value === 'exact' || value === 'estimated' ? value : null
}

const UNBOUND_PROJECT = 'unbound'

function safeProjectKey(value: unknown): string {
  return isProjectId(value) ? value : UNBOUND_PROJECT
}

function isNightOwlHour(hour: number): boolean {
  return hour >= 0 && hour < 5
}

function completedSessionKeys(source: string, sessionId: string, projectId: string, petId: string): string[] {
  return sessionScopes(sessionId, projectId, UNBOUND_PROJECT).map(scope => hexDigest([
    'session-v1',
    petId,
    source,
    sessionId.slice(0, MAX_EVENT_ID_LENGTH),
    scope,
  ].join(':'), KEY_LENGTH))
}

function eventTokenKey(event: AgentStatusEvent, petId: string): string {
  const explicit = safeEventId(event.sourceEventId) ?? safeEventId(event.eventId)
  if (explicit) return hexDigest(`token-v1:${petId}:${event.source}:${explicit}`, KEY_LENGTH)
  return hexDigest([
    'token-v1',
    petId,
    event.source,
    event.sessionId.slice(0, MAX_EVENT_ID_LENGTH),
    safeProjectKey(event.projectId),
    event.state,
    String(event.timestamp),
  ].join(':'), KEY_LENGTH)
}

export function isRewardableEvent(event: AgentStatusEvent): boolean {
  return !isIntegrationTestEvent(event)
    && (event.state === 'success' || event.tokenUsage !== undefined)
}

// Agents with a local log (Codex, Claude Code) get tokens only from that ledger; their live-event usage is ignored or the same message counts twice.
export function planEvent(
  event: AgentStatusEvent,
  petId: string,
  occurredAt: number,
  calendar: Calendar,
): { completion: CompletionFact | null; token: TokenFact | null; nightOwl: boolean } {
  const adapterId = safeAdapterId(event.adapterId ?? event.source)
  const succeeded = event.state === 'success'
  const hasLocalLog = LOCAL_USAGE_ADAPTER_IDS.has(adapterId) || LOCAL_USAGE_SOURCES.has(event.source)
  const quality = hasLocalLog ? null : safeQuality(event.tokenUsage?.quality)
  return {
    completion: succeeded
      ? {
          sessionKeys: completedSessionKeys(event.source, event.sessionId, safeProjectKey(event.projectId), petId),
          petId,
          localDate: calendar.localDate(occurredAt),
          adapterId,
          completedAt: occurredAt,
        }
      : null,
    token: quality
      ? {
          key: eventTokenKey(event, petId),
          petId,
          adapterId,
          occurredAt,
          input: safeToken(event.tokenUsage?.input),
          output: safeToken(event.tokenUsage?.output),
          quality,
        }
      : null,
    nightOwl: succeeded && isNightOwlHour(calendar.localHour(occurredAt)),
  }
}

/** history 補帳用；重設之前完成的 session 不補回，否則剛重設就被 reconcile 加回去。 */
export function planReconciled(
  fact: AchievementCompletedSessionFact,
  resetAt: number,
  now: () => number,
  calendar: Calendar,
): { completion: CompletionFact; nightOwl: boolean } | null {
  const petId = safePetId(fact.petId)
  const source = safeAdapterId(fact.source)
  const sessionId = safeEventId(fact.sessionId)
  const completedAt = Number.isFinite(fact.completedAt) ? fact.completedAt : now()
  if (!sessionId || completedAt < resetAt) return null
  return {
    completion: {
      sessionKeys: completedSessionKeys(source, sessionId, safeProjectKey(fact.projectId), petId),
      petId,
      localDate: calendar.localDate(completedAt),
      adapterId: safeAdapterId(fact.adapterId),
      completedAt,
    },
    nightOwl: isNightOwlHour(calendar.localHour(completedAt)),
  }
}

/** 帳本比掃描器多留一天，掃描截止點附近的紀錄才不會剛匯入就被清掉。 */
export function tokenLedgerCompactBefore(now: number, retentionDays: number): number {
  return now - (retentionDays + 1) * DAY_MS
}

export function planLocalUsage(record: LocalTokenUsageFact, now: number, compactBefore: number): LocalUsageFact | null {
  const adapterId = safeAdapterId(record.adapterId)
  const sourceEventId = safeEventId(record.sourceEventId)
  if (!sourceEventId || !LOCAL_USAGE_ADAPTER_IDS.has(adapterId)) return null
  const occurredAt = Number.isFinite(record.occurredAt) ? Math.min(record.occurredAt, now) : now
  if (occurredAt < compactBefore) return null
  return {
    key: hexDigest(`local-token-v1:${adapterId}:${sourceEventId}`, KEY_LENGTH),
    adapterId,
    occurredAt,
    total: Math.min(MAX_TOKEN_COUNT, safeToken(record.input) + safeToken(record.output)),
  }
}

export function evaluationContext(
  counts: AchievementCounts,
  nightOwlCompletion: boolean,
  progression?: ProgressionSnapshot,
): AchievementEvaluationContext {
  const petQuality: AchievementTokenQuality = counts.tokenRows <= 0
    ? 'none'
    : counts.tokenEstimated > 0 ? 'estimated' : 'exact'
  return {
    completedSessions: counts.completedSessions,
    completedSessionsToday: counts.completedSessionsToday,
    tokenTotal: Math.min(MAX_TOKEN_COUNT, counts.petTokens + counts.localTokens),
    tokenQuality: petQuality !== 'none' ? petQuality : counts.localTokens > 0 ? 'exact' : 'none',
    adapterCount: counts.adapterCount,
    activeDays: counts.activeDays,
    nightOwlCompletion,
    currentStreak: Math.max(0, asInteger(progression?.currentStreak)),
    level: Math.max(1, asInteger(progression?.level, 1)),
  }
}

export function unlockFor(petId: string, evaluation: AchievementEvaluation, unlockedAt: number): AchievementUnlock | null {
  const definition = DEFINITION_BY_ID.get(evaluation.id)
  if (!definition) return null
  return {
    petId,
    achievementId: definition.id,
    version: definition.version,
    unlockedAt,
    titleKey: definition.titleKey,
    descriptionKey: definition.descriptionKey,
    visualReward: definition.visualReward,
    tokenQuality: evaluation.tokenQuality ?? 'none',
  }
}

export interface UnlockRecord {
  achievementId: unknown
  unlockedAt: number
  tokenQuality: unknown
}

export function achievementViews(
  records: readonly UnlockRecord[],
  context: AchievementEvaluationContext,
): { totalUnlocked: number; achievements: AchievementView[] } {
  const unlocked = new Map<AchievementId, UnlockRecord>()
  for (const record of records) {
    const id = record.achievementId
    if (typeof id === 'string' && DEFINITION_BY_ID.has(id)) unlocked.set(id as AchievementId, record)
  }
  return {
    totalUnlocked: unlocked.size,
    achievements: ACHIEVEMENT_DEFINITIONS.map(definition => {
      const record = unlocked.get(definition.id)
      const unlockedAt = record ? record.unlockedAt : 0
      return {
        id: definition.id,
        version: definition.version,
        titleKey: definition.titleKey,
        descriptionKey: definition.descriptionKey,
        visualReward: definition.visualReward,
        unlocked: Boolean(record),
        ...(unlockedAt > 0 ? { unlockedAt } : {}),
        tokenQuality: record ? (safeQuality(record.tokenQuality) ?? 'none') : 'none',
        category: definition.category,
        hidden: definition.hidden === true,
        progress: definition.progress(context),
      }
    }),
  }
}
