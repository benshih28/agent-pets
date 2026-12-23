import zhTWMessages from './locales/zh-TW.json' with { type: 'json' }
import enUSMessages from './locales/en-US.json' with { type: 'json' }
import petZhTW from './locales/pet/zh-TW.json' with { type: 'json' }
import petEnUS from './locales/pet/en-US.json' with { type: 'json' }
import panelZhTW from './locales/panel/zh-TW.json' with { type: 'json' }
import panelEnUS from './locales/panel/en-US.json' with { type: 'json' }
import pluginsZhTW from './locales/plugins/zh-TW.json' with { type: 'json' }
import pluginsEnUS from './locales/plugins/en-US.json' with { type: 'json' }
import onboardingZhTW from './locales/onboarding/zh-TW.json' with { type: 'json' }
import onboardingEnUS from './locales/onboarding/en-US.json' with { type: 'json' }
import permissionZhTW from './locales/permission/zh-TW.json' with { type: 'json' }
import permissionEnUS from './locales/permission/en-US.json' with { type: 'json' }
import growthZhTW from './locales/growth/zh-TW.json' with { type: 'json' }
import growthEnUS from './locales/growth/en-US.json' with { type: 'json' }
import designZhTW from './locales/design/zh-TW.json' with { type: 'json' }
import designEnUS from './locales/design/en-US.json' with { type: 'json' }
import reliabilityZhTW from './locales/reliability/zh-TW.json' with { type: 'json' }
import reliabilityEnUS from './locales/reliability/en-US.json' with { type: 'json' }
import updateZhTW from './locales/update/zh-TW.json' with { type: 'json' }
import updateEnUS from './locales/update/en-US.json' with { type: 'json' }
import zhTWErrors from './locales/errors.zh-TW.json' with { type: 'json' }
import type { AppLocale } from './types/locale.ts'

export type TranslationParams = Record<string, string | number>

const messages = {
  ...zhTWMessages,
  ...petZhTW,
  ...panelZhTW,
  ...pluginsZhTW,
  ...onboardingZhTW,
  ...permissionZhTW,
  ...growthZhTW,
  ...designZhTW,
  ...reliabilityZhTW,
  ...updateZhTW,
}

export type TranslationKey = keyof typeof messages

// 顯式標註 Record<TranslationKey, string>：en-US 缺漏或多出 key 會在編譯期報錯
const englishMessages: Record<TranslationKey, string> = {
  ...enUSMessages,
  ...petEnUS,
  ...panelEnUS,
  ...pluginsEnUS,
  ...onboardingEnUS,
  ...permissionEnUS,
  ...growthEnUS,
  ...designEnUS,
  ...reliabilityEnUS,
  ...updateEnUS,
}

export function fillTemplate(template: string, params: TranslationParams = {}): string {
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? `{${name}}`))
}

// 一個語系一份 PluralRules；建構成本高，而複數文案常出現在列表裡。
const pluralRules = new Map<AppLocale, Intl.PluralRules>()
function pluralCategory(locale: AppLocale, count: number): Intl.LDMLPluralRule {
  let rules = pluralRules.get(locale)
  if (!rules) {
    rules = new Intl.PluralRules(locale)
    pluralRules.set(locale, rules)
  }
  return rules.select(count)
}

export interface Translator {
  t(key: TranslationKey, params?: TranslationParams): string
  tPlural(key: string, count: number, params?: TranslationParams): string
  translateBackendError(value: unknown): string
}

/** 目前語系由呼叫端擁有：畫面是 Vue ref，主程序是一般變數。 */
export function createTranslator(currentLocale: () => AppLocale): Translator {
  function table(): Record<TranslationKey, string> {
    return currentLocale() === 'en-US' ? englishMessages : messages
  }

  function t(key: TranslationKey, params: TranslationParams = {}): string {
    return fillTemplate(table()[key], params)
  }

  function tPlural(key: string, count: number, params: TranslationParams = {}): string {
    const texts: Record<string, string> = table()
    const template = texts[`${key}.${pluralCategory(currentLocale(), count)}`] ?? texts[`${key}.other`] ?? texts[key]
    return template === undefined ? key : fillTemplate(template, { ...params, count })
  }

  function translateBackendError(value: unknown): string {
    const raw = typeof value === 'string' ? value : value instanceof Error ? value.message : ''
    if (!raw) return t('design.operationFailed')
    if (currentLocale() === 'en-US') return raw

    const exact: Record<string, string> = zhTWErrors
    if (exact[raw]) return exact[raw]
    if (raw.startsWith('Configuration is not valid JSON:')) return `設定不是有效的 JSON：${raw.slice('Configuration is not valid JSON:'.length).trim()}`
    if (raw.startsWith('Configuration root must be an object:')) return `設定根節點必須是物件：${raw.slice('Configuration root must be an object:'.length).trim()}`
    if (raw.startsWith('Unsupported MCP client:')) return `不支援的 MCP client：${raw.slice('Unsupported MCP client:'.length).trim()}`
    if (raw.startsWith('MCP setup requires absolute')) return 'MCP 設定需要絕對的 Node.js 與 bridge 路徑'
    if (raw.startsWith('MCP removal requires absolute')) return 'MCP 移除需要絕對的 Node.js 與 bridge 路徑'
    const codexStatus = raw.match(/^Codex usage request failed \((\d+)\)\.$/)
    if (codexStatus) return `Codex 用量請求失敗（${codexStatus[1]}）。`
    const claudeStatus = raw.match(/^Claude usage request failed \((\d+)\)\.$/)
    if (claudeStatus) return `Claude 用量請求失敗（${claudeStatus[1]}）。`
    return raw
  }

  return { t, tPlural, translateBackendError }
}
