import { createTranslator } from '#shared/i18n.ts'
import { DEFAULT_LOCALE, isAppLocale, type AppLocale } from '#shared/types/locale.ts'

let current: AppLocale = DEFAULT_LOCALE

export const locale = {
  get value(): AppLocale { return current },
}

export function setLocale(value: unknown): void {
  current = isAppLocale(value) ? value : DEFAULT_LOCALE
}

export const { t, translateBackendError } = createTranslator(() => current)
