import { DAY_MS } from './time.ts'

export function localDateKey(timestamp: number): string {
  const date = new Date(timestamp)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

// Noon avoids DST edges where midnight may not exist or repeat.
export function dateOffset(key: string, offset: number): string {
  const date = new Date(`${key}T12:00:00`)
  date.setDate(date.getDate() + offset)
  return localDateKey(date.getTime())
}

export function previousLocalDate(key: string): string {
  return dateOffset(key, -1)
}

export function localHour(timestamp: number): number {
  return new Date(timestamp).getHours()
}

/** YYYY-MM-DD 的曆日序號（與時區無關）；格式不對或日期不存在回 null。 */
export function calendarDayNumber(key: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return null
  const time = Date.parse(`${key}T00:00:00Z`)
  // Date.parse 會把 02-30 進位成三月，要比對還原結果。
  return Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== key ? null : time / DAY_MS
}
