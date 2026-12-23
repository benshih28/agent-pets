import { ref } from 'vue'
import { createTranslator } from '#shared/i18n.ts'
import { DEFAULT_LOCALE, isAppLocale, type AppLocale } from '#shared/types/locale.ts'
import { STORAGE_KEYS } from '#src/utils/storage-keys.ts'
import { readStored, writeStored } from '#src/utils/local-storage.ts'

export const locale = ref<AppLocale>(readStored(STORAGE_KEYS.locale))

export const { t, tPlural, translateBackendError } = createTranslator(() => locale.value)

const HTML_LANG: Record<AppLocale, string> = { 'zh-TW': 'zh-TW', 'en-US': 'en' }

function syncDocumentLang(value: AppLocale): void {
  if (typeof document !== 'undefined') document.documentElement.lang = HTML_LANG[value]
}

syncDocumentLang(locale.value)

export function getLocale(): AppLocale {
  return locale.value
}

export function setLocale(value: unknown): AppLocale {
  const next = isAppLocale(value) ? value : DEFAULT_LOCALE
  locale.value = next
  syncDocumentLang(next)
  writeStored(STORAGE_KEYS.locale, next)
  return next
}
