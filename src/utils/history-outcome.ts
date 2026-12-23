import type { TranslationKey } from '#shared/i18n.ts'
import type { HistorySessionOutcome } from '#shared/types/history.ts'

export const HISTORY_OUTCOME_LABEL_KEYS = {
  success: 'growth.outcomeSuccess',
  error: 'growth.outcomeError',
  cancelled: 'growth.outcomeCancelled',
  active: 'growth.outcomeActive',
  incomplete: 'growth.outcomeIncomplete',
} as const satisfies Record<HistorySessionOutcome, TranslationKey>
