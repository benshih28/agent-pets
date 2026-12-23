// 型號名稱可能含客戶、組織或部署名稱，只有整個由公開詞彙組成的才原樣交給插件。
import { calendarDayNumber } from '#shared/utils/local-date.ts'

const MODEL_FAMILIES: ReadonlySet<string> = new Set([
  'claude', 'opus', 'sonnet', 'haiku', 'fable', 'mythos',
  'gpt', 'chatgpt', 'codex', 'o1', 'o3', 'o4',
  'gemini',
])
// 單獨出現時什麼型號都不是，一定要跟著系列名稱。
const MODEL_WORDS: ReadonlySet<string> = new Set([
  ...MODEL_FAMILIES,
  'instant', '4o', 'flash',
  'max', 'mini', 'nano', 'pro', 'lite', 'turbo',
  'fast', 'sol', 'terra', 'luna', 'preview', 'latest', 'chat', 'thinking', 'instruct', 'spark', 'deep', 'research', 'oss', '20b', '120b',
])

const MAX_PUBLIC_MODEL_LENGTH = 48
// 限制版本的總位數，電話或帳號不能拆成一串兩位數混過去。
const MAX_VERSION_DIGITS = 4
const VERSION = /^\d{1,2}(?:\.\d{1,2})?$/
const DATE = /-(20[2-9]\d)(-?)(\d{2})\2(\d{2})(?=-|$)/

export function publicModel(name: string): string {
  if (name === '') return 'unknown'
  if (name.length > MAX_PUBLIC_MODEL_LENGTH) return 'other'
  // 日期至多一段，先整段拿掉，剩下的每段只能是詞彙或版本號。
  const date = DATE.exec(name)
  if (date && calendarDayNumber(`${date[1]}-${date[3]}-${date[4]}`) === null) return 'other'
  const segments = (date ? name.replace(DATE, '') : name).split('-')
  if (!segments.some(segment => MODEL_FAMILIES.has(segment))) return 'other'
  let digits = 0
  for (const segment of segments) {
    if (MODEL_WORDS.has(segment)) continue
    digits += segment.replace('.', '').length
    if (!VERSION.test(segment) || digits > MAX_VERSION_DIGITS) return 'other'
  }
  return name
}
