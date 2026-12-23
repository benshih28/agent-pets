import type { HistoryTokenQuality } from './history.ts'

export type AchievementId =
  | 'hello_world'
  | 'getting_serious'
  | 'night_owl'
  | 'one_million'
  | 'polyglot_agents'
  | 'busy_day'
  | 'loyal_companion'
  | 'old_friend'
  | 'level_10'
  | 'level_20'
  | 'sessions_10'
  | 'sessions_500'
  | 'streak_3'
  | 'streak_30'

export type AchievementCategory = 'milestone' | 'habit' | 'explore' | 'level'

export interface AchievementProgress {
  current: number
  target: number
}

export type AchievementTranslationKey =
  | 'achievementHelloWorld'
  | 'achievementGettingSerious'
  | 'achievementNightOwl'
  | 'achievementOneMillion'
  | 'achievementPolyglotAgents'
  | 'achievementBusyDay'
  | 'achievementLoyalCompanion'
  | 'achievementOldFriend'
  | 'achievementLevel10'
  | 'achievementLevel20'
  | 'achievementHelloWorldHelp'
  | 'achievementGettingSeriousHelp'
  | 'achievementNightOwlHelp'
  | 'achievementOneMillionHelp'
  | 'achievementPolyglotAgentsHelp'
  | 'achievementBusyDayHelp'
  | 'achievementLoyalCompanionHelp'
  | 'achievementOldFriendHelp'
  | 'achievementLevel10Help'
  | 'achievementLevel20Help'
  | 'growth.achievementSessions10'
  | 'growth.achievementSessions10Help'
  | 'growth.achievementSessions500'
  | 'growth.achievementSessions500Help'
  | 'growth.achievementStreak3'
  | 'growth.achievementStreak3Help'
  | 'growth.achievementStreak30'
  | 'growth.achievementStreak30Help'

export type AchievementTokenQuality = HistoryTokenQuality
export type AchievementVisualReward = 'sparkle' | 'badge'

export interface AchievementEvaluationContext {
  completedSessions: number
  completedSessionsToday: number
  tokenTotal: number
  tokenQuality: AchievementTokenQuality
  adapterCount: number
  activeDays: number
  nightOwlCompletion: boolean
  currentStreak: number
  level: number
}

export interface AchievementEvaluation {
  id: AchievementId
  tokenQuality?: Exclude<AchievementTokenQuality, 'none'>
}

export interface AchievementDefinition {
  id: AchievementId
  version: number
  titleKey: AchievementTranslationKey
  descriptionKey: AchievementTranslationKey
  visualReward: AchievementVisualReward
  category: AchievementCategory
  /** Shown as "???" until unlocked, to keep some discovery. */
  hidden?: boolean
  progress: (context: AchievementEvaluationContext) => AchievementProgress
  evaluate: (context: AchievementEvaluationContext) => AchievementEvaluation | null
}

export interface AchievementUnlock {
  petId: string
  achievementId: AchievementId
  version: number
  unlockedAt: number
  titleKey: AchievementTranslationKey
  descriptionKey: AchievementTranslationKey
  visualReward: AchievementVisualReward
  tokenQuality: AchievementTokenQuality
}

export interface AchievementView {
  id: AchievementId
  version: number
  titleKey: AchievementTranslationKey
  descriptionKey: AchievementTranslationKey
  visualReward: AchievementVisualReward
  unlocked: boolean
  unlockedAt?: number
  tokenQuality: AchievementTokenQuality
  category: AchievementCategory
  hidden: boolean
  progress: AchievementProgress
}

export interface AchievementSnapshot {
  schemaVersion: 1
  generatedAt: number
  petId: string
  totalUnlocked: number
  achievements: AchievementView[]
}

interface AchievementRule extends Omit<AchievementDefinition, 'progress' | 'evaluate'> {
  target: number
  measure: (context: AchievementEvaluationContext) => number
  /** 只有 token 資料可用時才解鎖，並記下資料品質。 */
  needsTokenData?: true
}

// 解鎖 ⇔ measure(context) >= target；進度是同一個量測值封頂在 target。
function defineAchievement({ target, measure, needsTokenData, ...definition }: AchievementRule): AchievementDefinition {
  return {
    ...definition,
    progress: context => ({ current: Math.min(target, measure(context)), target }),
    evaluate: (context) => {
      if (!(measure(context) >= target)) return null
      if (!needsTokenData) return { id: definition.id }
      return context.tokenQuality === 'none' ? null : { id: definition.id, tokenQuality: context.tokenQuality }
    },
  }
}

const rules: readonly AchievementRule[] = [
  {
    id: 'hello_world',
    version: 1,
    category: 'milestone',
    titleKey: 'achievementHelloWorld',
    descriptionKey: 'achievementHelloWorldHelp',
    visualReward: 'sparkle',
    target: 1,
    measure: c => c.completedSessions,
  },
  {
    id: 'getting_serious',
    version: 1,
    category: 'milestone',
    titleKey: 'achievementGettingSerious',
    descriptionKey: 'achievementGettingSeriousHelp',
    visualReward: 'badge',
    target: 100,
    measure: c => c.completedSessions,
  },
  {
    id: 'night_owl',
    version: 1,
    category: 'explore',
    hidden: true,
    titleKey: 'achievementNightOwl',
    descriptionKey: 'achievementNightOwlHelp',
    visualReward: 'sparkle',
    target: 1,
    measure: c => c.nightOwlCompletion ? 1 : 0,
  },
  {
    id: 'one_million',
    version: 1,
    category: 'milestone',
    titleKey: 'achievementOneMillion',
    descriptionKey: 'achievementOneMillionHelp',
    visualReward: 'badge',
    target: 1_000_000,
    measure: c => c.tokenTotal,
    needsTokenData: true,
  },
  {
    id: 'polyglot_agents',
    version: 1,
    category: 'explore',
    titleKey: 'achievementPolyglotAgents',
    descriptionKey: 'achievementPolyglotAgentsHelp',
    visualReward: 'badge',
    target: 3,
    measure: c => c.adapterCount,
  },
  {
    id: 'busy_day',
    version: 1,
    category: 'habit',
    titleKey: 'achievementBusyDay',
    descriptionKey: 'achievementBusyDayHelp',
    visualReward: 'sparkle',
    target: 20,
    measure: c => c.completedSessionsToday,
  },
  {
    id: 'loyal_companion',
    version: 1,
    category: 'habit',
    titleKey: 'achievementLoyalCompanion',
    descriptionKey: 'achievementLoyalCompanionHelp',
    visualReward: 'badge',
    target: 7,
    measure: c => c.currentStreak,
  },
  {
    id: 'old_friend',
    version: 1,
    category: 'habit',
    titleKey: 'achievementOldFriend',
    descriptionKey: 'achievementOldFriendHelp',
    visualReward: 'badge',
    target: 30,
    measure: c => c.activeDays,
  },
  {
    id: 'level_10',
    version: 1,
    category: 'level',
    titleKey: 'achievementLevel10',
    descriptionKey: 'achievementLevel10Help',
    visualReward: 'sparkle',
    target: 10,
    measure: c => c.level,
  },
  {
    id: 'level_20',
    version: 1,
    category: 'level',
    titleKey: 'achievementLevel20',
    descriptionKey: 'achievementLevel20Help',
    visualReward: 'badge',
    target: 20,
    measure: c => c.level,
  },
  {
    id: 'sessions_10',
    version: 1,
    category: 'milestone',
    titleKey: 'growth.achievementSessions10',
    descriptionKey: 'growth.achievementSessions10Help',
    visualReward: 'sparkle',
    target: 10,
    measure: c => c.completedSessions,
  },
  {
    id: 'sessions_500',
    version: 1,
    category: 'milestone',
    titleKey: 'growth.achievementSessions500',
    descriptionKey: 'growth.achievementSessions500Help',
    visualReward: 'badge',
    target: 500,
    measure: c => c.completedSessions,
  },
  {
    id: 'streak_3',
    version: 1,
    category: 'habit',
    titleKey: 'growth.achievementStreak3',
    descriptionKey: 'growth.achievementStreak3Help',
    visualReward: 'sparkle',
    target: 3,
    measure: c => c.currentStreak,
  },
  {
    id: 'streak_30',
    version: 1,
    category: 'habit',
    titleKey: 'growth.achievementStreak30',
    descriptionKey: 'growth.achievementStreak30Help',
    visualReward: 'badge',
    target: 30,
    measure: c => c.currentStreak,
  },
]

export const ACHIEVEMENT_DEFINITIONS = Object.freeze(rules.map(defineAchievement))

export function evaluateAchievements(context: AchievementEvaluationContext): AchievementEvaluation[] {
  return ACHIEVEMENT_DEFINITIONS
    .map(definition => definition.evaluate(context))
    .filter((result): result is AchievementEvaluation => result !== null)
}
