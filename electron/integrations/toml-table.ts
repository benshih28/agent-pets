// 沒有 TOML 相依套件，所以設定檔逐行改寫；「某張表從哪一行到哪一行」只在這裡判斷。

const KEY = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(\.|$)/y

/** `a . "b"` → `['a', 'b']`；不是合法的鍵則為 null。 */
function keySegments(text: string): string[] | null {
  const segments: string[] = []
  KEY.lastIndex = 0
  for (let more = true; more;) {
    const match = KEY.exec(text)
    if (!match) return null
    segments.push(match[1] ?? match[2] ?? match[3]!)
    more = match[4] === '.'
  }
  return segments
}

const HEADER = /^\s*(\[\[?)((?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\]"'#])+)(\]\]?)\s*(?:#.*)?$/

function parseHeader(line: string): { array: boolean, segments: string[] } | null {
  const match = HEADER.exec(line)
  if (!match || match[1]!.length !== match[3]!.length) return null
  const segments = keySegments(match[2]!)
  return segments && { array: match[1] === '[[', segments }
}

/** 表頭所在行與下一個表頭（任何寫法，含 `[[…]]` 與行尾註解）之間：[header, end)；沒有這張表則為 null。 */
export function tomlTableRange(lines: readonly string[], ...name: string[]): [header: number, end: number] | null {
  const wanted = JSON.stringify(name)
  const header = lines.findIndex(line => {
    const parsed = parseHeader(line)
    return parsed !== null && !parsed.array && JSON.stringify(parsed.segments) === wanted
  })
  if (header < 0) return null
  const next = lines.findIndex((line, index) => index > header && parseHeader(line) !== null)
  return [header, next < 0 ? lines.length : next]
}
