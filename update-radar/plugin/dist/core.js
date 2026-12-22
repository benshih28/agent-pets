const X_PROFILE_USERNAME = 'thsottiaux'

function xProfileSource(username) {
  const profileUrl = `https://x.com/${username}`
  return {
    id: `x-${username}`, label: `@${username}`, provider: 'x', ai: 'openai', product: 'social', kind: 'x-public-profile', username,
    url: profileUrl, publicUrl: profileUrl, maxItems: 20, intervalSec: 600,
  }
}

// 使用者可以在插件設定整組關掉的 AI；每個來源用 ai 欄位歸到其中一組，settingKey 對應 plugin.json 的布林設定。
// 加一組 AI 時，這裡、它的來源與 plugin.json 的 contributes.settings 都要加。
export const AI_GROUPS = Object.freeze([
  Object.freeze({ id: 'openai', label: 'OpenAI · Codex', settingKey: 'showOpenAi' }),
  Object.freeze({ id: 'anthropic', label: 'Claude', settingKey: 'showClaude' }),
  Object.freeze({ id: 'google', label: 'Gemini', settingKey: 'showGemini' }),
])

// 解析規則的版本：改了任何來源的解析方式（標題、拆條、類型判斷等）就加一。存檔的版本不同時不沿用 ETag／Last-Modified，
// 否則上游沒變時回 304，會一直沿用舊規則解析出的結果（例如 0.4.4 只收 1 版 Claude Code）。
// 2：0.5.0（Claude Code 收最近 10 版、OpenAI #### 日期標題、Gemini 來源）。
export const PARSER_VERSION = 2

export const SOURCE_DEFINITIONS = Object.freeze([
  {
    id: 'openai-api', label: 'OpenAI API', provider: 'openai', ai: 'openai', product: 'api', kind: 'dated-markdown',
    url: 'https://developers.openai.com/api/docs/changelog.md',
    publicUrl: 'https://developers.openai.com/api/docs/changelog', splitBullets: false, maxItems: 48, intervalSec: 3600,
  },
  {
    id: 'openai-deprecations', label: 'OpenAI Deprecations', provider: 'openai', ai: 'openai', product: 'api', kind: 'dated-markdown',
    url: 'https://developers.openai.com/api/docs/deprecations.md',
    publicUrl: 'https://developers.openai.com/api/docs/deprecations', splitBullets: false, maxItems: 32, intervalSec: 3600,
  },
  {
    id: 'anthropic-platform', label: 'Claude Platform', provider: 'anthropic', ai: 'anthropic', product: 'api', kind: 'dated-markdown',
    url: 'https://platform.claude.com/docs/en/release-notes/overview.md',
    publicUrl: 'https://platform.claude.com/docs/en/release-notes/overview', splitBullets: true, maxItems: 48, intervalSec: 3600,
  },
  {
    id: 'anthropic-model-deprecations', label: 'Claude Models', provider: 'anthropic', ai: 'anthropic', product: 'model', kind: 'dated-markdown',
    url: 'https://platform.claude.com/docs/en/about-claude/model-deprecations.md',
    publicUrl: 'https://platform.claude.com/docs/en/about-claude/model-deprecations', splitBullets: false, maxItems: 24, intervalSec: 3600,
  },
  {
    id: 'claude-code', label: 'Claude Code', provider: 'anthropic', ai: 'anthropic', product: 'claude-code', kind: 'github-releases',
    repo: 'anthropics/claude-code',
    url: 'https://api.github.com/repos/anthropics/claude-code/releases?per_page=10',
    // 近期每版常有 100 條以上，以版本數計：讀最近 10 版，放不進面板訊息時由 worker 從最舊的版本整版捨棄（trimByRelease）。
    publicUrl: 'https://github.com/anthropics/claude-code/releases', maxItems: 1000, trimByRelease: true, intervalSec: 3600,
  },
  {
    id: 'gemini-api', label: 'Gemini API', provider: 'google', ai: 'google', product: 'api', kind: 'dated-markdown',
    // ai.google.dev/gemini-api/docs/changelog 已轉址到 AI Studio；直接讀最終網址，權限只需要 aistudio.google.com。
    url: 'https://aistudio.google.com/docs/changelog.md',
    publicUrl: 'https://aistudio.google.com/docs/changelog', splitBullets: true, boldLeadTitles: true,
    // 每條都是一整段說明；面板訊息上限 256 KB，筆數與摘要長度比其他來源保守。
    maxItems: 24, summaryMaxLength: 320, intervalSec: 3600,
  },
  // Gemini CLI 每天發 nightly 與 preview；只收正式版，所以一次多讀幾筆才夠找到最近的正式版。
  // 內容是 PR 標題清單：只取 What's Changed 區塊，拿掉作者與 PR 連結，chore／docs／test 等維護項目不列入。
  {
    id: 'gemini-cli', label: 'Gemini CLI', provider: 'google', ai: 'google', product: 'gemini-cli', kind: 'github-releases',
    repo: 'google-gemini/gemini-cli', stableOnly: true, pullRequestTitles: true,
    url: 'https://api.github.com/repos/google-gemini/gemini-cli/releases?per_page=30',
    publicUrl: 'https://github.com/google-gemini/gemini-cli/releases', maxItems: 60, intervalSec: 3600,
  },
  xProfileSource(X_PROFILE_USERNAME),
  {
    id: 'codex-resets', label: 'Codex 重設', provider: 'codex', ai: 'openai', product: 'quota', kind: 'codex-reset-status',
    url: 'https://codex-resets.com/api/v1/status', publicUrl: 'https://codex-resets.com/', maxItems: 0, intervalSec: 600,
  },
])

const MONTHS = Object.freeze({
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
})
const POST_TEXT_PATTERN = /<div[^>]*class="[^"]*whitespace-pre-wrap[^"]*wrap-(?:break-word|anywhere)[^"]*"[^>]*>([\s\S]*?)<\/div>/
const POST_TIMESTAMP_PATTERN = /"timestamp":(\d{13})/
const EMBEDDED_VALUE_PATTERN = /value:("(?:\\.|[^"\\])*")/g
const X_LOGIN_WALL_PATTERN = /JavaScript is not available/
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000

export function truncate(value, maxLength) {
  const text = String(value ?? '')
  return text.length <= maxLength ? text : `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`
}

function stableHash(value) {
  let left = 0x811c9dc5
  let right = 0x9e3779b9
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    left = Math.imul(left ^ code, 0x01000193) >>> 0
    right = Math.imul(right ^ code, 0x85ebca6b) >>> 0
  }
  return `${left.toString(16).padStart(8, '0')}${right.toString(16).padStart(8, '0')}`
}

function isoDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  return date.toISOString().slice(0, 10)
}

function parseDateText(value, fallbackYear) {
  const isoMatch = value.match(/^(\d{4})-(\d{2})-(\d{2})(?::|\b)/)
  if (isoMatch) return isoDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]))
  const monthMatch = value.match(/^([A-Za-z]+)\s+(\d{1,2})(?:,\s*(\d{4}))?\b/)
  if (!monthMatch) return null
  const month = MONTHS[monthMatch[1].toLowerCase()]
  const year = Number(monthMatch[3] ?? fallbackYear)
  return month && Number.isInteger(year) ? isoDate(year, month, Number(monthMatch[2])) : null
}

function stripMarkdown(value) {
  return String(value ?? '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[`*~>#|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:!?。！？])/g, '$1')
    .trim()
}

function firstSentence(value) {
  const clean = stripMarkdown(value)
  return truncate(clean.match(/^(.{24,180}?[.!?。！？])(?:\s|$)/)?.[1] ?? clean, 180)
}

// 變更紀錄的條目以動詞開頭（可能先有 [VSCode] 這類標籤）；開頭動詞比全文關鍵字可靠，
// 例如「Fixed logout reporting success when the sign-in was not removed」是修正而不是移除。
const LEADING_CHANGE_VERBS = Object.freeze([
  [/^deprecat(?:ed|es|e)\b/, 'deprecated'],
  [/^(?:removed|removes|dropped)\b/, 'removed'],
  [/^(?:fixed|fixes)\b/, 'fixed'],
  [/^(?:improved|improves|changed|changes|updated|updates|reduced|increased|made|renamed)\b/, 'improved'],
  [/^(?:added|adds|introduced|released|releases|launched|launches)\b/, 'added'],
])

// 開頭的「[Claude Code on the web]」或「Remote Control:」只是標示範圍。先照原本的開頭判斷，判斷不出來才去掉
// 「範圍:」再判斷一次：「Remote Control: Fixed … remove the folder」不會被內文的 remove 判成移除，
// 「Changed forceLoginOrgUUID: …」「Fixed for mods: …」這類開頭本來就是動詞的也不受影響。
function leadingChangeType(title) {
  const lead = title.trim().toLowerCase().replace(/^\[[^\]]{1,40}\]\s*/, '')
  const scoped = lead.match(/^[a-z0-9][\w .&/+-]{0,30}:\s+(.+)$/)?.[1]
  for (const candidate of scoped ? [lead, scoped] : [lead]) {
    for (const [pattern, type] of LEADING_CHANGE_VERBS) if (pattern.test(candidate)) return type
  }
  return null
}

function inferChangeType(text, title = '') {
  const leading = leadingChangeType(title)
  if (leading) return leading
  const normalized = text.toLowerCase()
  if (/\b(deprecat|sunset|retir|shut(?:ting)? down)\w*/.test(normalized)) return 'deprecated'
  if (/\b(remov(?:e|ed|al)|no longer available)\b/.test(normalized)) return 'removed'
  if (/\bfix(?:ed|es)?\b/.test(normalized)) return 'fixed'
  if (/\b(improv(?:e|ed|ement)|updat(?:e|ed)|lowered|reduced|expanded)\b/.test(normalized)) return 'improved'
  return 'added'
}

// 粗體標題是名詞片語（「Gemini 4 Argon deprecation」「Lyria 4 (lyria-4) generally available (GA)」），
// 內文常順帶提到別的模型被移除；標題能判斷時以標題為準。
function inferBoldTitleChangeType(title, text) {
  const normalized = title.toLowerCase()
  if (/\b(?:deprecat\w*|discontinu\w*|shut ?down|sunset\w*|retir\w*)\b/.test(normalized)) return 'deprecated'
  if (/\bremov\w*\b/.test(normalized)) return 'removed'
  if (/\bfix\w*\b/.test(normalized)) return 'fixed'
  // 「no longer available」這類說法表示東西本身沒了，要在下面的 available 判成新增之前攔下；
  // 只認這幾種完整說法，「can now be turned off」「unavailable errors」不算移除。
  if (/\bno longer (?:available|supported|accessible)\b|\b(?:is|are|was|were|has been|have been) (?:now )?(?:unavailable|turned off)\b/.test(normalized)) return 'removed'
  if (/\b(?:generally available|ga|released?|launch\w*|new|preview|available)\b/.test(normalized)) return 'added'
  return inferChangeType(text, title)
}

function inferCategory(text, product) {
  if (product === 'claude-code' || product === 'gemini-cli') return 'developer-tool'
  if (product === 'social') return 'feature'
  const normalized = text.toLowerCase()
  const namesModel = /\b(?:gpt[- ](?:\d|image|live|realtime|transcribe)|claude[- ](?:opus|sonnet|haiku|\d)|gemini[- ](?!api\b|cli\b)[a-z0-9]|o\d(?:\b|-))/.test(normalized)
  const lifecycle = /\b(?:new model|released|launched|deprecat\w*|retir\w*|model snapshots?|chat-latest snapshot)\b/.test(normalized)
  if (namesModel && lifecycle) return 'new-model'
  if (/\b(codex|claude code|gemini cli|sdk|cli|command line|vs ?code|mcp|developer tool)\b/.test(normalized)) return 'developer-tool'
  if (/\b(api|endpoint|parameter|header|rate limit|pricing|token|prompt cach|v1\/)\b/.test(normalized)) return 'api-change'
  return 'feature'
}

function extractSubjects(raw, metadata = '') {
  const values = []
  for (const match of raw.matchAll(/`([^`\n]{1,80})`/g)) values.push(match[1])
  for (const match of metadata.matchAll(/(?:Model|API):\s*([^·]+)/gi)) values.push(match[1].trim())
  return [...new Set(values.filter(value => /^[\w./:+ -]{1,80}$/.test(value)))].slice(0, 12)
}

function extractEffectiveAt(text) {
  const match = text.match(/(?:shut down|shutdown|removed|retired|effective)(?:\s+on|\s+date\s*(?:is|:))?\s+([A-Za-z]+\s+\d{1,2},\s+\d{4})/i)
  return match ? parseDateText(match[1]) : null
}

function extractReplacement(raw) {
  return raw.match(/(?:migrate|switch|replacement|replace(?:d)?)(?:\s+from\s+`[^`]+`)?\s+(?:to|is)\s+`([^`]{1,80})`/i)?.[1] ?? null
}

const RETIREMENT_DATE_HEADER = /\b(?:shutdown|retirement)\s+date\b/i
const RETIREMENT_MODEL_HEADER = /\b(?:model|system|snapshot|endpoint)/i
const RETIREMENT_REPLACEMENT_HEADER = /\breplacement\b/i
// 一次公告可能有數十列（例如 2023-07-06 有 34 項）；main.js 的儲存驗證共用這個上限，兩邊不一致時重新載入會丟掉資料。
export const MAX_RETIREMENTS = 64

function isTableLine(line) {
  return line.trim().startsWith('|')
}

// 儲存格內的 \| 是同一格裡的多個名稱（例如別名與快照），不是欄位分隔。
function tableCells(line) {
  return line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(cell => cell.replace(/\\\|/g, ' / ').trim())
}

// 停用公告的重點（哪些型號、哪天停用、改用什麼）都在表格裡；壓成一段文字後就讀不出來，所以逐列解析。
export function extractRetirements(raw) {
  const rows = []
  const lines = String(raw ?? '').split('\n')
  for (let index = 0; index < lines.length - 1; index += 1) {
    if (!isTableLine(lines[index]) || !/^\s*\|?\s*:?-{3,}/.test(lines[index + 1])) continue
    const header = tableCells(lines[index])
    const dateIndex = header.findIndex(cell => RETIREMENT_DATE_HEADER.test(cell))
    const replacementIndex = header.findIndex(cell => RETIREMENT_REPLACEMENT_HEADER.test(cell))
    const modelIndex = header.findIndex((cell, cellIndex) => (
      cellIndex !== dateIndex && cellIndex !== replacementIndex && RETIREMENT_MODEL_HEADER.test(cell)
    ))
    if (dateIndex < 0 || modelIndex < 0) continue
    for (let rowIndex = index + 2; rowIndex < lines.length && isTableLine(lines[rowIndex]); rowIndex += 1) {
      const cells = tableCells(lines[rowIndex])
      const model = truncate(stripMarkdown(cells[modelIndex] ?? '').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')'), 120)
      if (!model) continue
      const replacement = replacementIndex >= 0 ? truncate(stripMarkdown(cells[replacementIndex] ?? ''), 120) : ''
      rows.push({ model, date: parseDateText(stripMarkdown(cells[dateIndex] ?? '')), replacement: replacement || null })
      if (rows.length >= MAX_RETIREMENTS) return rows
    }
  }
  return rows
}

function metadataAndBody(raw) {
  const lines = raw.split('\n').map(line => line.trim()).filter(Boolean)
  if (/^(Feature|Update|Fix|Announcement)(?:\s*·.*)?$/i.test(lines[0] ?? '')) {
    return { metadata: lines[0], body: lines.slice(1).join('\n') }
  }
  return { metadata: '', body: lines.join('\n') }
}

function normalizeUpdate(definition, rawEntry) {
  const { metadata, body } = metadataAndBody(rawEntry.body)
  const plain = stripMarkdown(body)
  if (!plain) return null
  const retirements = extractRetirements(body)
  // 表格已另外解析；摘要只留說明文字，分類仍用全文判斷。
  const prose = retirements.length ? stripMarkdown(body.split('\n').filter(line => !isTableLine(line)).join('\n')) : plain
  const retirementDates = retirements.map(row => row.date).filter(Boolean).sort()
  const replacements = [...new Set(retirements.map(row => row.replacement).filter(Boolean))]
  // Gemini 每條以「**標題**: 說明」開頭；其他來源維持第一句當標題，否則識別碼會變、舊項目會重新通知。
  // 變更紀錄每行約 80 字就換行，長標題的粗體會跨行，換行收成一個空白。
  const boldLeadMatch = definition.boldLeadTitles ? body.match(/^\s*\*\*([^*]{3,180}?)\*\*:?\s/)?.[1] : null
  const boldLead = boldLeadMatch ? boldLeadMatch.replace(/\s+/g, ' ').trim() : null
  const title = rawEntry.headingTitle || boldLead || firstSentence(body)
  const version = rawEntry.version ?? null
  const canonicalBody = stripMarkdown(rawEntry.body)
  const identity = [definition.id, rawEntry.publishedAt ?? '', version ?? '', title, stableHash(canonicalBody)].join('\n')
  return {
    id: `${definition.provider}-${stableHash(identity)}`,
    sourceId: definition.id,
    provider: definition.provider,
    product: definition.product,
    category: inferCategory(`${metadata} ${title} ${plain}`, definition.product),
    changeType: boldLead
      ? inferBoldTitleChangeType(stripMarkdown(boldLead), `${metadata} ${title} ${plain}`)
      : inferChangeType(`${metadata} ${title} ${plain}`, stripMarkdown(title)),
    title: truncate(stripMarkdown(title), 180),
    // 條列式來源大多一條只有一句，標題就是全文；不重複存一份，狀態才放得進 256 KB 的面板訊息上限。
    summary: prose === stripMarkdown(title) ? '' : truncate(prose, definition.summaryMaxLength ?? 700),
    publishedAt: rawEntry.publishedAt ?? null,
    effectiveAt: extractEffectiveAt(plain) ?? retirementDates[0] ?? null,
    version,
    subjects: extractSubjects(rawEntry.body, metadata),
    replacement: extractReplacement(rawEntry.body) ?? (replacements.length === 1 ? truncate(replacements[0], 80) : null),
    ...(retirements.length ? { retirements } : {}),
    sourceUrl: rawEntry.sourceUrl ?? definition.publicUrl,
  }
}

function extractDatedSections(markdown) {
  const sections = []
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  let contextYear = null
  let current = null
  const push = () => {
    if (current?.lines.some(line => line.trim())) sections.push(current)
    current = null
  }
  // OpenAI 變更紀錄在 2026-12 改成「## Full changelog / ### 月份 / #### 日期」，日期標題多降了一層。
  for (const line of lines) {
    const heading = line.match(/^(#{2,4})\s+(.+?)\s*$/)
    if (heading) {
      const month = heading[2].match(/^[A-Za-z]+,\s*(\d{4})$/)
      if (month) { push(); contextYear = Number(month[1]); continue }
      const publishedAt = parseDateText(heading[2], contextYear)
      if (publishedAt) {
        push()
        current = {
          level: heading[1].length,
          publishedAt,
          // Gemini 的日期標題後面帶錨點，例如「December 18, 2026 {#12-18-2026}」。
          headingTitle: heading[2].replace(/\s*\{#[^}]*\}\s*$/, '').replace(/^\d{4}-\d{2}-\d{2}:?\s*/, '').replace(/^[A-Za-z]+\s+\d{1,2}(?:,\s*\d{4})?:?\s*/, '').trim(),
          lines: [],
        }
        continue
      }
      // 比日期標題高一層以上的非日期標題代表日期段落結束；日期在 ## 或 ### 時沿用只有 ## 才結束的規則。
      if (current && heading[1].length < Math.max(current.level, 3)) push()
    }
    if (current) current.lines.push(line)
  }
  push()
  return sections
}

const NOTICE_DATE_HEADER = /\bnotice\s+date\b/i
const AFFECTED_HEADER = /\baffected\b/i
const MAX_NOTICE_TITLE_NAMES = 3

// OpenAI 停用頁改成「停用日 | 受影響項目 | 替代 | 公告日」的總表後就沒有日期標題了。
// 改以公告日分組，一次公告成一筆；同一列從「即將停用」移到「已停用」表時內容相同，識別碼不變，不會再通知一次。
function extractNoticeTableSections(markdown) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const groups = new Map()
  for (let index = 0; index < lines.length - 1; index += 1) {
    if (!isTableLine(lines[index]) || !/^\s*\|?\s*:?-{3,}/.test(lines[index + 1])) continue
    const header = tableCells(lines[index])
    const shutdownIndex = header.findIndex(cell => RETIREMENT_DATE_HEADER.test(cell))
    const noticeIndex = header.findIndex(cell => NOTICE_DATE_HEADER.test(cell))
    const affectedIndex = header.findIndex(cell => AFFECTED_HEADER.test(cell))
    const replacementIndex = header.findIndex(cell => RETIREMENT_REPLACEMENT_HEADER.test(cell))
    let rowIndex = index + 2
    for (; rowIndex < lines.length && isTableLine(lines[rowIndex]); rowIndex += 1) {
      if (shutdownIndex < 0 || noticeIndex < 0 || affectedIndex < 0) continue
      const cells = tableCells(lines[rowIndex])
      const publishedAt = parseDateText(stripMarkdown(cells[noticeIndex] ?? ''))
      const affected = cells[affectedIndex] ?? ''
      const name = stripMarkdown(affected).replace(/\(\s+/g, '(').replace(/\s+\)/g, ')')
      if (!publishedAt || !name) continue
      const shutdown = stripMarkdown(cells[shutdownIndex] ?? '')
      const replacement = replacementIndex >= 0 ? cells[replacementIndex] ?? '' : ''
      if (!groups.has(publishedAt)) groups.set(publishedAt, new Map())
      const rows = groups.get(publishedAt)
      const key = `${shutdown}\n${name}`
      if (!rows.has(key)) rows.set(key, { shutdown, affected, replacement, name })
    }
    index = rowIndex - 1
  }

  return [...groups.entries()]
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([publishedAt, rowMap]) => {
      const rows = [...rowMap.values()].sort((left, right) => {
        // 同一公告的列可能分散在「即將停用」與「已停用」表；固定排序，列跨表移動時標題與識別碼才不會變。
        const leftKey = JSON.stringify([parseDateText(left.shutdown) ?? left.shutdown, left.name, stripMarkdown(left.replacement)])
        const rightKey = JSON.stringify([parseDateText(right.shutdown) ?? right.shutdown, right.name, stripMarkdown(right.replacement)])
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
      })
      const names = rows.slice(0, MAX_NOTICE_TITLE_NAMES).map(row => row.name).join(' · ')
      const more = rows.length > MAX_NOTICE_TITLE_NAMES ? ` +${rows.length - MAX_NOTICE_TITLE_NAMES}` : ''
      const headingTitle = `Deprecated: ${names}${more}`
      // 只保留正規化後的三個欄位，原表的欄寬或狀態欄變動不會改變內容雜湊。
      const lines = [
        headingTitle,
        '',
        '| Shutdown date | Affected model | Recommended replacement |',
        '| --- | --- | --- |',
        ...rows.map(row => `| ${row.shutdown} | ${row.affected} | ${row.replacement} |`),
      ]
      return { publishedAt, headingTitle, lines }
    })
}

function splitTopLevelBullets(lines) {
  const chunks = []
  let current = null
  for (const line of lines) {
    const bullet = line.match(/^[-*]\s+(.+)$/)
    if (bullet) { if (current) chunks.push(current.join('\n')); current = [bullet[1]] } else if (current) current.push(line)
  }
  if (current) chunks.push(current.join('\n'))
  return chunks.filter(chunk => stripMarkdown(chunk))
}

export function parseDatedMarkdown(definition, markdown) {
  if (typeof markdown !== 'string' || markdown.length === 0) return []
  const updates = []
  const datedSections = extractDatedSections(markdown)
  const sections = datedSections.length ? datedSections : extractNoticeTableSections(markdown)
  for (const section of sections) {
    const bullets = definition.splitBullets ? splitTopLevelBullets(section.lines) : []
    for (const [position, chunk] of (bullets.length ? bullets : [section.lines.join('\n')]).entries()) {
      const update = normalizeUpdate(definition, { body: chunk, publishedAt: section.publishedAt, headingTitle: section.headingTitle })
      if (update) updates.push(bullets.length ? { ...update, position } : update)
      if (updates.length >= definition.maxItems) return updates
    }
  }
  return updates
}

const MAINTENANCE_PULL_REQUEST = /^(?:chore|ci|test|tests|build|docs|style|revert)(?:\([^)]*\))?!?:/i
const PULL_REQUEST_CHANGE_TYPES = Object.freeze([
  [/^feat(?:\([^)]*\))?!?:/i, 'added'],
  [/^fix(?:\([^)]*\))?!?:/i, 'fixed'],
  [/^(?:perf|refactor)(?:\([^)]*\))?!?:/i, 'improved'],
])

// GitHub 自動產生的 release notes：「* fix(core): add a limit by @user in https://github.com/…/pull/1」。
// 只取 What's Changed 區塊，拿掉作者與 PR 連結；維護項目全部被濾掉時保留原清單，版本仍有內容可看。
// GitHub 產生的發布說明結尾是「**Full Changelog**: <網址>」；不拿掉的話會被當成上一條的續行。
const FULL_CHANGELOG_LINE = /^\s*\*\*Full Changelog\*\*/i

function pullRequestEntries(lines) {
  // 依標題切成章節，每個章節各自拆條列，續行才不會跨章節接到上一條。
  const sections = []
  let current = { heading: '', lines: [] }
  for (const line of lines) {
    const heading = line.match(/^#{1,4}\s+(.+?)\s*$/)
    if (heading) {
      sections.push(current)
      current = { heading: heading[1], lines: [] }
      continue
    }
    if (!FULL_CHANGELOG_LINE.test(line)) current.lines.push(line)
  }
  sections.push(current)
  const isChanges = section => /^what'?s changed$/i.test(section.heading)
  // 手寫的發布說明沒有 What's Changed 時改收各章節的條列（不含 New Contributors），否則這一版會整個被略過、不通知。
  const chosen = sections.some(isChanges)
    ? sections.filter(isChanges)
    : sections.filter(section => !/^new contributors$/i.test(section.heading))
  const entries = chosen.flatMap(section => splitTopLevelBullets(section.lines)).map((chunk) => {
    const text = chunk.replace(/\s+by @[A-Za-z0-9-]+(?:\[bot\])?\s+in\s+https:\/\/github\.com\/\S+\s*$/u, '').trim()
    const cherryPick = text.match(/^fix\(patch\):\s*cherry-pick\s+([0-9a-f]{7,40})\b/i)
    if (cherryPick) return { body: `Patch release: cherry-picked ${cherryPick[1]}.`, changeType: 'fixed', maintenance: false }
    const changeType = PULL_REQUEST_CHANGE_TYPES.find(([pattern]) => pattern.test(text))?.[1] ?? null
    const body = text.replace(/^[a-z]+(?:\([^)]*\))?!?:\s*/i, '')
    return { body: body ? `${body[0].toUpperCase()}${body.slice(1)}` : body, changeType, maintenance: MAINTENANCE_PULL_REQUEST.test(text) }
  }).filter(entry => stripMarkdown(entry.body))
  const kept = entries.filter(entry => !entry.maintenance)
  return kept.length ? kept : entries
}

export function parseGithubReleases(definition, jsonText) {
  let releases
  try { releases = JSON.parse(jsonText) } catch { throw new Error('invalid_github_json') }
  if (!Array.isArray(releases)) throw new Error('invalid_github_json')
  const updates = []
  const releasesUrl = `https://github.com/${definition.repo}/releases/`
  for (const release of releases.slice(0, definition.stableOnly ? 30 : 10)) {
    if (!release || typeof release.tag_name !== 'string') continue
    if (definition.stableOnly && (release.prerelease !== false || release.draft === true)) continue
    const version = truncate(release.tag_name, 80)
    const published = typeof release.published_at === 'string' ? new Date(release.published_at) : null
    const validPublished = published && Number.isFinite(published.getTime()) ? published : null
    // publishedAt 是 UTC 日期、算進識別碼，不能改；面板與通知改用 publishedAtTime 顯示本地日期與時間（台灣晚上發布的版本常是隔天）。
    const publishedAt = validPublished ? validPublished.toISOString().slice(0, 10) : null
    const publishedAtTime = validPublished ? validPublished.toISOString() : null
    const sourceUrl = typeof release.html_url === 'string' && release.html_url.startsWith(releasesUrl)
      ? release.html_url : definition.publicUrl
    const bodyLines = typeof release.body === 'string' ? release.body.replace(/\r\n?/g, '\n').split('\n') : []
    const chunks = definition.pullRequestTitles
      ? pullRequestEntries(bodyLines)
      : splitTopLevelBullets(bodyLines).map(body => ({ body, changeType: null }))
    const releaseUpdates = []
    for (const [position, chunk] of chunks.entries()) {
      const update = normalizeUpdate(definition, { body: chunk.body, publishedAt, headingTitle: '', version, sourceUrl })
      if (update) {
        releaseUpdates.push({
          ...update,
          ...(publishedAtTime ? { publishedAtTime } : {}),
          ...(chunk.changeType ? { changeType: chunk.changeType } : {}),
          position,
        })
      }
    }
    // 面板以版本為單位顯示，只收完整版本，否則版本卡的分類數量會少算；最新版本超過上限時才截斷。
    if (updates.length > 0 && updates.length + releaseUpdates.length > definition.maxItems) break
    updates.push(...releaseUpdates.slice(0, definition.maxItems))
    if (updates.length >= definition.maxItems) break
  }
  return updates
}

function decodeHtmlText(value) {
  const decodePoint = (digits, radix) => {
    const point = Number.parseInt(digits, radix)
    return Number.isInteger(point) && point >= 0 && point <= 0x10FFFF ? String.fromCodePoint(point) : ''
  }
  return value.replace(/<br\s*\/?\s*>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]{1,6});/gi, (_match, digits) => decodePoint(digits, 16))
    .replace(/&#(\d{1,7});/g, (_match, digits) => decodePoint(digits, 10))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'").replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

// 建立 Intl.DateTimeFormat 很慢（排序上千則時每次建立要數百毫秒），依時區重用。
const DATE_KEY_FORMATTERS = new Map()

function dateKeyFormatter(timeZone) {
  const key = timeZone ?? ''
  if (!DATE_KEY_FORMATTERS.has(key)) {
    DATE_KEY_FORMATTERS.set(key, new Intl.DateTimeFormat('en-CA', {
      year: 'numeric', month: '2-digit', day: '2-digit', ...(timeZone ? { timeZone } : {}),
    }))
  }
  return DATE_KEY_FORMATTERS.get(key)
}

export function localDateKey(value, timeZone) {
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  const parts = Object.fromEntries(dateKeyFormatter(timeZone).formatToParts(date).map(part => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function profilePostPattern(username) {
  const escapedUsername = escapeRegExp(username)
  return new RegExp(String.raw`data-href="\/${escapedUsername}\/status\/(\d{1,19})"`, 'g')
}

function normalizedXUpdate({ id, text, createdAt, timeZone, postKind, replyToId = null }) {
  const definition = SOURCE_DEFINITIONS.find(source => source.kind === 'x-public-profile')
  const update = normalizeUpdate(definition, {
    body: text, headingTitle: '', publishedAt: localDateKey(createdAt, timeZone),
    sourceUrl: `https://x.com/${definition.username}/status/${id}`,
  })
  return update ? {
    ...update, id: `x-${id}`, publishedAtTime: createdAt.toISOString(), postKind,
    ...(replyToId ? { replyToId: `x-${replyToId}` } : {}),
  } : null
}

export function parseXProfile(html, options = {}) {
  const definition = SOURCE_DEFINITIONS.find(source => source.kind === 'x-public-profile')
  if (!definition || typeof html !== 'string') throw new Error('x_profile_invalid')
  if (!html.includes(`@${definition.username}`)) {
    // 2026-12 起 x.com 對未登入的訪客只回這個要求啟用 JavaScript 的空殼頁面，不再附帶貼文。
    throw new Error(X_LOGIN_WALL_PATTERN.test(html) ? 'x_login_required' : 'x_profile_invalid')
  }
  const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now())
  if (!Number.isFinite(now.getTime())) throw new Error('x_profile_invalid')
  const today = localDateKey(now, options.timeZone)
  const matches = [...html.matchAll(profilePostPattern(definition.username))]
  if (matches.length === 0) throw new Error('x_profile_format_changed')
  const updates = []
  const seen = new Set()
  for (let index = 0; index < matches.length && updates.length < 20; index += 1) {
    const id = matches[index][1]
    if (seen.has(id)) continue
    seen.add(id)
    const start = matches[index].index ?? 0
    const end = matches[index + 1]?.index ?? Math.min(html.length, start + 100_000)
    const fragment = html.slice(start, end)
    const timestamp = Number(fragment.match(POST_TIMESTAMP_PATTERN)?.[1])
    const textMatch = fragment.match(POST_TEXT_PATTERN)
    if (!Number.isFinite(timestamp) || !textMatch) continue
    const createdAt = new Date(timestamp)
    if (createdAt.getTime() > now.getTime() + MAX_FUTURE_SKEW_MS || localDateKey(createdAt, options.timeZone) !== today) continue
    const update = normalizedXUpdate({ id, text: decodeHtmlText(textMatch[1]), createdAt, timeZone: options.timeZone, postKind: 'root' })
    if (update) updates.push(update)
  }
  return updates
}

function conversationPayloads(html) {
  const payloads = []
  let inspected = 0
  for (const match of html.matchAll(new RegExp(EMBEDDED_VALUE_PATTERN.source, 'g'))) {
    if (++inspected > 100) break
    try {
      const decoded = JSON.parse(match[1])
      if (!decoded.includes('threaded_conversation_with_injections_v2')) continue
      const payload = JSON.parse(decoded)
      if (payload?.data?.threaded_conversation_with_injections_v2) payloads.push(payload)
    } catch {}
  }
  return payloads
}

function timelineTweetResults(payload) {
  const results = []
  const instructions = payload?.data?.threaded_conversation_with_injections_v2?.instructions
  if (!Array.isArray(instructions)) return results
  for (const instruction of instructions.slice(0, 20)) {
    if (!Array.isArray(instruction?.entries)) continue
    for (const entry of instruction.entries.slice(0, 100)) {
      if (entry?.content?.content?.tweet_results) results.push(entry.content.content.tweet_results)
      for (const item of (Array.isArray(entry?.content?.items) ? entry.content.items.slice(0, 100) : [])) {
        if (item?.item?.content?.tweet_results) results.push(item.item.content.tweet_results)
      }
    }
  }
  return results
}

export function parseXSelfReplies(html, options = {}) {
  const definition = SOURCE_DEFINITIONS.find(source => source.kind === 'x-public-profile')
  const rootId = String(options.rootId ?? '')
  if (typeof html !== 'string' || !/^\d{1,19}$/.test(rootId) || !html.includes(rootId)) throw new Error('x_conversation_invalid')
  const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now())
  const today = localDateKey(now, options.timeZone)
  const payloads = conversationPayloads(html)
  if (!definition || !Number.isFinite(now.getTime()) || payloads.length === 0) throw new Error('x_conversation_format_changed')
  const candidates = new Map()
  for (const payload of payloads) {
    for (const tweetResult of timelineTweetResults(payload)) {
      const tweet = tweetResult?.result
      const id = String(tweetResult?.rest_id ?? tweet?.rest_id ?? '')
      const replyToId = String(tweet?.reply_to_results?.rest_id ?? '')
      if (!/^\d{1,19}$/.test(id) || candidates.has(id)
        || tweet?.core?.user_results?.result?.core?.screen_name !== definition.username
        || tweet?.reply_to_user_results?.result?.core?.screen_name !== definition.username
        || !/^\d{1,19}$/.test(replyToId)) continue
      candidates.set(id, { id, replyToId, tweet })
    }
  }
  const updates = []
  const parents = new Set([rootId])
  const pending = [...candidates.values()]
  for (let pass = 0; pass < 20 && pending.length > 0; pass += 1) {
    let accepted = false
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const candidate = pending[index]
      if (!parents.has(candidate.replyToId)) continue
      pending.splice(index, 1)
      const timestamp = Number(candidate.tweet?.details?.created_at_ms)
      const text = typeof candidate.tweet?.details?.full_text === 'string' ? candidate.tweet.details.full_text.trim() : ''
      const createdAt = new Date(timestamp)
      if (!Number.isFinite(timestamp) || !text || createdAt.getTime() > now.getTime() + MAX_FUTURE_SKEW_MS
        || localDateKey(createdAt, options.timeZone) !== today) continue
      const update = normalizedXUpdate({ id: candidate.id, text, createdAt, timeZone: options.timeZone, postKind: 'self-reply', replyToId: candidate.replyToId })
      if (update) { updates.push(update); parents.add(candidate.id); accepted = true }
    }
    if (!accepted) break
  }
  return updates
}

export function parseSource(definition, body) {
  if (definition.kind === 'dated-markdown') return parseDatedMarkdown(definition, body)
  if (definition.kind === 'github-releases') return parseGithubReleases(definition, body)
  throw new Error('unsupported_source_kind')
}

// storage 與面板訊息用的精簡格式：每則更新的物件鍵與重複值（來源、分類、版本、網址等）佔了一半以上的位元組，
// 所以改成「值表＋固定欄位的列」。只在寫入 storage、送訊息時轉換，worker 與面板內部仍用原本的更新物件。
// 列：[...PACKED_VALUE_FIELDS 在值表的索引（-1 表示沒有這個欄位）, id, title, 摘要模式, 摘要, subjects, position, 其他欄位?]
// 摘要模式 0：摘要原文；1：摘要 = title + 這段。subjects 沒有時為 0，position 沒有時為 -1。
// GitHub 原文連結只接受該 repo 的 releases 頁本身或它底下的路徑；worker 與面板共用，`/releases-other` 這類前綴相同的路徑不放行。
export function isGithubReleasePath(repo, pathname) {
  const base = `/${repo}/releases`
  return pathname === base || pathname.startsWith(`${base}/`)
}

export const PACKED_UPDATES_VERSION = 1
export const PACKED_VALUE_FIELDS = Object.freeze([
  'sourceId', 'provider', 'product', 'category', 'changeType', 'publishedAt', 'publishedAtTime',
  'version', 'previousVersion', 'sourceUrl', 'effectiveAt', 'replacement',
])
const PACKED_ROW_FIELDS = new Set([...PACKED_VALUE_FIELDS, 'id', 'title', 'summary', 'subjects', 'position'])

export function packUpdates(updates) {
  const values = []
  const indexes = new Map()
  const intern = (value) => {
    const key = JSON.stringify(value)
    let index = indexes.get(key)
    if (index === undefined) {
      index = values.length
      values.push(value)
      indexes.set(key, index)
    }
    return index
  }
  // 解析結果與 isStoredUpdate 都保證標題與摘要是字串；不是的話不收。
  const rows = updates.filter(update => typeof update.title === 'string' && typeof update.summary === 'string').map((update) => {
    const row = PACKED_VALUE_FIELDS.map(field => (Object.hasOwn(update, field) && update[field] !== undefined ? intern(update[field]) : -1))
    const tail = update.title.length > 0 && update.summary.startsWith(update.title)
    const extra = {}
    for (const [key, value] of Object.entries(update)) {
      if (value !== undefined && !PACKED_ROW_FIELDS.has(key)) extra[key] = value
    }
    row.push(
      update.id,
      update.title,
      tail ? 1 : 0,
      tail ? update.summary.slice(update.title.length) : update.summary,
      Array.isArray(update.subjects) ? update.subjects : 0,
      Number.isSafeInteger(update.position) ? update.position : -1,
    )
    if (Object.keys(extra).length > 0) row.push(extra)
    return row
  })
  return { v: PACKED_UPDATES_VERSION, values, rows }
}

// 讀不懂的列直接略過；欄位內容的檢查交給讀取端原本的驗證。
export function unpackUpdates(packed) {
  if (!packed || packed.v !== PACKED_UPDATES_VERSION || !Array.isArray(packed.values) || !Array.isArray(packed.rows)) return []
  const { values } = packed
  const fieldCount = PACKED_VALUE_FIELDS.length
  const updates = []
  for (const row of packed.rows) {
    if (!Array.isArray(row) || row.length < fieldCount + 6 || row.length > fieldCount + 7) continue
    const update = {}
    let valid = true
    for (const [column, field] of PACKED_VALUE_FIELDS.entries()) {
      const index = row[column]
      if (index === -1) continue
      if (!Number.isSafeInteger(index) || index < 0 || index >= values.length) { valid = false; break }
      update[field] = values[index]
    }
    const [id, title, summaryMode, summary, subjects, position, extra] = row.slice(fieldCount)
    if (!valid || typeof id !== 'string') continue
    update.id = id
    if ((summaryMode !== 0 && summaryMode !== 1) || typeof title !== 'string' || typeof summary !== 'string') continue
    update.title = title
    update.summary = summaryMode === 1 ? `${title}${summary}` : summary
    if (subjects !== 0) update.subjects = subjects
    if (position !== -1) update.position = position
    if (extra !== undefined) {
      if (!extra || typeof extra !== 'object' || Array.isArray(extra)) continue
      for (const [key, value] of Object.entries(extra)) {
        if (key !== '__proto__' && !Object.hasOwn(update, key)) update[key] = value
      }
    }
    updates.push(update)
  }
  return updates
}

function versionParts(version) {
  return String(version ?? '').match(/\d+/g)?.map(Number) ?? []
}

export function compareVersions(left, right) {
  const a = versionParts(left)
  const b = versionParts(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference) return difference
  }
  return 0
}

// 同一天發布多版（例如 v2.1.349～v2.1.351）時依版號排序、新版在前，即使較舊的版本當天較晚才補發。
// 不在比較函式裡另外比版號（夾著其他來源的項目時會失去遞移性）：同來源、同一天的版本把當天的發布時間
// 由晚到早依序分給由新到舊的版本，當成排序鍵。「同一天」以本地日期判斷，與面板顯示的日期一致
// （publishedAt 是 UTC 日期，台灣同一天的版本可能跨 UTC 午夜，洛杉磯則相反）。
function sortDay(update, timeZone) {
  return (update.publishedAtTime ? localDateKey(update.publishedAtTime, timeZone) : null) ?? update.publishedAt ?? null
}

function versionSortKeys(updates, daysOf) {
  const days = new Map()
  for (const update of updates) {
    const day = update.version ? daysOf.get(update) : null
    if (!day) continue
    const dayKey = `${update.sourceId}\n${day}`
    if (!days.has(dayKey)) days.set(dayKey, new Map())
    const versions = days.get(dayKey)
    const time = String(update.publishedAtTime ?? update.publishedAt)
    if (!versions.has(update.version) || time > versions.get(update.version)) versions.set(update.version, time)
  }
  const keys = new Map()
  for (const [dayKey, versions] of days) {
    if (versions.size < 2) continue
    const byVersion = [...versions.keys()].sort((left, right) => compareVersions(right, left))
    const times = [...versions.values()].sort().reverse()
    byVersion.forEach((version, index) => keys.set(`${dayKey}\n${version}`, times[index]))
  }
  return keys
}

export function sortUpdates(updates, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  // 排序鍵先算好再排序：比較函式會被呼叫上萬次，不能在裡面換算日期。
  const daysOf = new Map(updates.filter(update => update.version).map(update => [update, sortDay(update, timeZone)]))
  const keys = versionSortKeys(updates, daysOf)
  const sortKeys = new Map(updates.map(update => [
    update,
    keys.get(`${update.sourceId}\n${daysOf.get(update)}\n${update.version}`) ?? String(update.publishedAtTime ?? update.publishedAt ?? ''),
  ]))
  return [...updates].sort((left, right) => {
    const date = sortKeys.get(right).localeCompare(sortKeys.get(left))
    return date || left.sourceId.localeCompare(right.sourceId) || compareVersions(right.version, left.version) || left.id.localeCompare(right.id)
  })
}

// 上一版由版號決定：同來源收錄到的版本依版號排序，比它小的最近一版就是上一版，不依賴清單順序。
// 收錄的版本裡沒有更舊的（最舊的一版，或更舊的版本已被訊息預算整版捨棄）時，沿用之前算出、確實比它舊的上一版；
// 否則只重抓別的來源時，Claude Code 最舊保留版的「上一版」就會消失。
export function withVersionComparisons(updates) {
  const versionsBySource = new Map()
  for (const update of updates) {
    if (!update.version) continue
    if (!versionsBySource.has(update.sourceId)) versionsBySource.set(update.sourceId, new Set())
    versionsBySource.get(update.sourceId).add(update.version)
  }
  const previousBySource = new Map()
  for (const [sourceId, versions] of versionsBySource) {
    const ordered = [...versions].sort(compareVersions)
    const previous = new Map()
    ordered.forEach((version, index) => {
      const older = ordered.slice(0, index).findLast(candidate => compareVersions(candidate, version) < 0)
      if (older) previous.set(version, older)
    })
    previousBySource.set(sourceId, previous)
  }
  return sortUpdates(updates).map(update => {
    const { previousVersion: earlier, ...rest } = update
    if (!update.version) return rest
    const computed = previousBySource.get(update.sourceId)?.get(update.version)
    const kept = typeof earlier === 'string' && compareVersions(earlier, update.version) < 0 ? earlier : undefined
    const previousVersion = computed ?? kept
    return previousVersion ? { ...rest, previousVersion } : rest
  })
}
