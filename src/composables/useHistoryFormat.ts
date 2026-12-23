import { locale, t } from '#src/i18n.ts'
import { durationParts, HISTORY_DURATION } from '#src/utils/intl-format.ts'
import { formatTokens, type TokenFormatMode } from '#src/utils/token-format.ts'

export function useHistoryFormat() {
  function tokens(value: number, mode: TokenFormatMode = 'compact'): string {
    return formatTokens(value, locale.value, mode)
  }

  function duration(ms: number): string {
    const { days, hours, minutes } = durationParts(ms, HISTORY_DURATION)
    if (days > 0) return t('growth.durationDays', { days, hours })
    if (hours > 0) return t('growth.durationHours', { hours, minutes })
    return t('growth.durationMinutes', { minutes })
  }

  return { tokens, duration }
}
