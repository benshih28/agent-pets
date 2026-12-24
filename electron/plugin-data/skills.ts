import * as fs from 'node:fs/promises'
import { constants, type Dirent } from 'node:fs'
import * as path from 'node:path'
import { isMap, parseDocument, visit } from 'yaml'
import type { PluginSkill, PluginSkillAgent, PluginSkillPlace, PluginSkillResult } from '#shared/types/plugin-data.ts'
import type { AgentConfigDirKind, ResolvedAgentConfigDirs } from '../agent-config-dirs.ts'

const SKILL_FILE = 'SKILL.md'
const HEAD_BYTES = 16 * 1024
const NAME_MAX = 128
const DESCRIPTION_MAX = 1_024

/** 每個根目錄各算，一處放太多東西不會擠掉別處的技能。 */
export const SKILL_SCAN_LIMITS = Object.freeze({
  directories: 5_000,
  entriesPerDirectory: 5_000,
  places: 500,
  rootMs: 1_000,
})
/** 底層的檔案操作沒辦法取消；超過這個時間就先回錯誤。 */
export const SKILL_ANSWER_MS = 15_000

interface SkillFile extends SkillHeader {
  /** 根目錄底下看到的資料夾名。 */
  folder: string
  /** 連結指到的資料夾名；不是連結時和 folder 相同。 */
  realFolder: string
  isLink: boolean
  /** 檔名就是 SKILL.md；不是時（skill.md），磁碟不分大小寫才會走到這裡。 */
  isExactName: boolean
}

interface SkillReader {
  /** 技能資料夾在根目錄下的第幾層；0 是根目錄本身。 */
  depth: { min: number, max: number }
  /** 這個工具列出的名稱；null 是不列。 */
  nameOf(file: SkillFile): string | null | undefined
}

/**
 * 以真的工具逐項量過（Claude Code 2.1.357、Codex 0.180.0、Gemini CLI 0.74.1、OpenCode 1.19.6），和各家文件有出入。
 * `scripts/ci-skill-readers.mjs` 每週在三個平台和最新版對照。
 */
const SKILL_READERS: Readonly<Record<PluginSkillAgent, SkillReader>> = {
  claude: { depth: { min: 1, max: 1 }, nameOf: file => file.description && file.folder },
  codex: {
    depth: { min: 0, max: 6 },
    nameOf({ name, realFolder, description, isLink, isExactName }) {
      const listed = name ?? realFolder
      return description && !isLink && isExactName && [...listed].length <= 64 ? listed : null
    },
  },
  gemini: { depth: { min: 0, max: 1 }, nameOf: ({ name, description }) => description && name?.replace(/[:\\/<>*?"|]/g, '-') },
  opencode: { depth: { min: 0, max: Infinity }, nameOf: ({ name, strict }) => strict ? name : null },
}

interface SkillRoot {
  label: string
  path: string
  /** 會讀這裡的工具；hidden 是它在這裡看不看隱藏資料夾，同一個工具在不同位置可能不同。 */
  agents: Partial<Record<PluginSkillAgent, { hidden: boolean }>>
}

/** 同一個目錄只掃一次，讀得到它的工具取聯集。 */
export function skillRoots(homeDir: string, dirs: ResolvedAgentConfigDirs): SkillRoot[] {
  const all = { hidden: true }
  const visible = { hidden: false }
  // 變數設了卻不能用時，不能說這個工具會讀預設位置。
  const own = (kind: AgentConfigDirKind, label: string, place: string, agents: SkillRoot['agents']): SkillRoot[] => {
    const { ignored, source, variable, path: directory } = dirs[kind]
    if (ignored) return []
    return [{ label: source === 'env' ? `$${variable}/${label}` : `~/${label}`, path: path.join(directory, place), agents }]
  }
  const inHome = (folder: string, agents: SkillRoot['agents']): SkillRoot => ({ label: `~/${folder}`, path: path.join(homeDir, folder), agents })
  const roots = [
    // CODEX_HOME 不能用時 Codex 會直接結束，什麼都不讀。
    inHome('.agents/skills', { ...dirs.codex.ignored ? {} : { codex: visible }, opencode: all }),
    ...own('gemini', '.agents/skills', '../.agents/skills', { gemini: visible }),
    ...own('gemini', '.gemini/skills', 'skills', { gemini: visible }),
    // OpenCode 固定讀家目錄這一個，不看 CLAUDE_CONFIG_DIR。
    inHome('.claude/skills', { opencode: all }),
    ...own('claude', dirs.claude.source === 'env' ? 'skills' : '.claude/skills', 'skills', { claude: all }),
    ...own('codex', dirs.codex.source === 'env' ? 'skills' : '.codex/skills', 'skills', { codex: visible }),
    ...['skill', 'skills'].flatMap(folder => [
      ...own('opencode', dirs.opencode.source === 'env' ? `opencode/${folder}` : `.config/opencode/${folder}`, folder, { opencode: visible }),
      inHome(`.opencode/${folder}`, { opencode: visible }),
    ]),
  ]
  const byPath = new Map<string, SkillRoot>()
  for (const root of roots) {
    const known = byPath.get(root.path)
    byPath.set(root.path, known ? { ...known, agents: { ...known.agents, ...root.agents } } : root)
  }
  return [...byPath.values()]
}

interface SkillHeader {
  name?: string
  description?: string
  /** 符合標準 YAML，或和標準的差別四個工具都接受。 */
  strict: boolean
}

const FRONT_MATTER = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/
// `description: 用法: 說明`：標準 YAML 不接受，四個工具都接受。
const UNQUOTED_COLON = /^([\w-]+):[ \t]+([^\s"'[{|>&*!#%@`].*:[ \t].*)$/gm
// `argument-hint: [a] [b]`：Claude Code 文件的寫法，只有 OpenCode 不接受。
const BRACKET_LIST = /^([\w-]+):[ \t]+(\[[^\]\n]*\][ \t]*\[.*)$/gm

const quoteValues = (yaml: string, pattern: RegExp) => yaml
  .replace(pattern, (_line, key: string, value: string) => `${key}: ${JSON.stringify(value.trimEnd())}`)

/** null 代表寫法有問題，各工具的處理不一樣，不能替它們下結論。 */
export function parseSkillHeader(text: string): SkillHeader | null {
  if (!text.replace(/^\ufeff/, '').startsWith('---')) return { strict: true }
  const body = FRONT_MATTER.exec(text)
  if (!body) return null
  const source = quoteValues(body[1] ?? '', BRACKET_LIST)
  const strict = source === (body[1] ?? '')
  // 有縮排的內容時，Claude Code 修補這種寫法的結果不同。
  if (!strict && /^[ \t]/m.test(source)) return null
  const read = (yaml: string) => parseDocument(yaml, { logLevel: 'silent', prettyErrors: false })
  let document = read(source)
  if (document.errors.some(error => error.code === 'BLOCK_AS_IMPLICIT_KEY')) document = read(quoteValues(source, UNQUOTED_COLON))
  if (document.errors.length > 0 || (document.contents !== null && !isMap(document.contents))) return null
  // `globs: *.ts` 會被讀成別名，而且不算錯誤。
  let hasAlias = false
  visit(document, { Alias() { hasAlias = true; return visit.BREAK } })
  if (hasAlias) return null
  const result: SkillHeader = { strict }
  for (const key of ['name', 'description'] as const) {
    const value = document.get(key) ?? undefined
    if (value === undefined) continue
    if (typeof value !== 'string') return null
    if (value.trim()) result[key] = value
  }
  return result
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f\s]+/g
// 看不見的格式字元，含會顛倒文字方向的；留下 emoji 與部分文字需要的 U+200C、U+200D。
const INVISIBLE = /(?![\u200c\u200d])\p{Cf}/gu

/** 檔案是別人寫的，只保留能安全顯示的單行文字。 */
function displayText(value: string, max: number): string {
  const text = [...value.toWellFormed().replace(INVISIBLE, '').replace(CONTROL, ' ').trim()]
  return text.length <= max ? text.join('') : `${text.slice(0, max - 1).join('')}…`
}

/** 整個名字都是看不見的字元時，仍要有東西可以顯示。 */
const displayName = (value: string): string => displayText(value, NAME_MAX) || '\ufffd'

const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '')

/** 具名管道與裝置檔可能永遠讀不完，所以先確認是一般檔案，開啟時也不等待。 */
async function readHead(file: string): Promise<string | null> {
  if (!(await fs.stat(file)).isFile()) return null
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    if (!(await handle.stat()).isFile()) return null
    const buffer = Buffer.alloc(HEAD_BYTES)
    let length = 0
    while (length < HEAD_BYTES) {
      const { bytesRead } = await handle.read(buffer, length, HEAD_BYTES - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    return buffer.toString('utf8', 0, length)
  } finally {
    await handle.close()
  }
}

interface Folder {
  segments: readonly string[]
  /** 從根目錄走到這裡經過的真實路徑，最後一個是自己；連結繞回其中之一就是循環。 */
  trail: readonly string[]
}

interface FoundSkill { header: SkillHeader, skill: PluginSkill }

interface Scan {
  skills: Map<string, FoundSkill | null>
  unread: PluginSkillPlace[]
  truncated: boolean
}

interface RootScan {
  scan: Scan
  root: SkillRoot
  readers: ReadonlyArray<{ agent: PluginSkillAgent, reader: SkillReader, seesHidden: boolean }>
  queue: Folder[]
  /** 這個根目錄還能回報幾個位置。 */
  places: number
  expired(): boolean
}

/** 每個回報的位置都從這裡拿額度，所以結果的大小有上限。 */
function takePlace(run: RootScan, segments: readonly string[]): PluginSkillPlace | null {
  if (run.places === 0) { run.scan.truncated = true; return null }
  run.places -= 1
  return { directory: run.root.label, path: displayText(segments.join('/'), DESCRIPTION_MAX) }
}

function reportUnread(run: RootScan, segments: readonly string[]): void {
  const place = takePlace(run, segments)
  if (place) run.scan.unread.push(place)
}

function listedBy(run: RootScan, segments: readonly string[], file: SkillFile): PluginSkill['locations'][number]['agents'] {
  const hidden = segments.some(segment => segment.startsWith('.'))
  return run.readers.flatMap(({ agent, reader, seesHidden }) => {
    if (segments.length < reader.depth.min || segments.length > reader.depth.max || (hidden && !seesHidden)) return []
    const name = reader.nameOf(file)
    return name ? [{ agent, name: displayName(name) }] : []
  })
}

async function addSkill(run: RootScan, { segments, trail }: Folder, entry: Dirent): Promise<void> {
  const { skills } = run.scan
  try {
    // 一律用標準檔名開啟：skill.md 算不算，由磁碟決定，和工具一樣。
    const logical = path.join(trail.at(-1)!, SKILL_FILE)
    const isLink = entry.isSymbolicLink()
    const file = isLink ? await fs.realpath(logical) : logical
    let found = skills.get(file)
    if (found === undefined) {
      const head = await readHead(file)
      const header = head === null ? null : parseSkillHeader(head)
      found = header && {
        header,
        skill: {
          name: displayText(header.name ?? '', NAME_MAX) || displayName(path.basename(path.dirname(file))),
          description: displayText(header.description ?? '', DESCRIPTION_MAX) || null,
          locations: [],
        },
      }
      skills.set(file, found)
    }
    if (!found) return reportUnread(run, segments)
    const place = takePlace(run, segments)
    const realFolder = path.basename(trail.at(-1)!)
    if (place) found.skill.locations.push({ ...place, agents: listedBy(run, segments, { ...found.header, folder: segments.at(-1) ?? realFolder, realFolder, isLink, isExactName: entry.name === SKILL_FILE }) })
  } catch (error) {
    if (!isMissing(error)) reportUnread(run, segments)
  }
}

/** 廣度優先：額度用完時，留下的是工具一定讀得到的淺層。 */
async function scanRoot(scan: Scan, root: SkillRoot, now: () => number): Promise<void> {
  const startedAt = now()
  const readers = (Object.keys(root.agents) as PluginSkillAgent[])
    .map(agent => ({ agent, reader: SKILL_READERS[agent], seesHidden: root.agents[agent]!.hidden }))
  const run: RootScan = {
    scan, root, readers, queue: [], places: SKILL_SCAN_LIMITS.places, expired: () => now() - startedAt > SKILL_SCAN_LIMITS.rootMs,
  }
  try {
    run.queue.push({ segments: [], trail: [await fs.realpath(root.path)] })
  } catch (error) {
    if (!isMissing(error)) reportUnread(run, [])
    return
  }
  for (let index = 0; index < run.queue.length; index += 1) {
    if (index >= SKILL_SCAN_LIMITS.directories || run.places === 0 || run.expired()) { scan.truncated = true; return }
    const folder = run.queue[index]!
    try {
      await scanFolder(run, folder)
    } catch (error) {
      if (!isMissing(error)) reportUnread(run, folder.segments)
    }
  }
}

async function scanFolder(run: RootScan, folder: Folder): Promise<void> {
  const real = folder.trail.at(-1)!
  const goesDeeper = folder.segments.length < Math.max(...run.readers.map(({ reader }) => reader.depth.max))
  const seesHidden = run.readers.some(reader => reader.seesHidden)
  const links: string[] = []
  let skillFile: Dirent | undefined
  let entries = 0
  for await (const entry of await fs.opendir(real)) {
    if (++entries > SKILL_SCAN_LIMITS.entriesPerDirectory || run.expired()) { run.scan.truncated = true; break }
    // 分大小寫的磁碟可以兩種檔名並存，標準的優先。
    if (!entry.isDirectory() && entry.name.toLowerCase() === SKILL_FILE.toLowerCase() && skillFile?.name !== SKILL_FILE) skillFile = entry
    if (goesDeeper && (seesHidden || !entry.name.startsWith('.'))) {
      if (entry.isDirectory()) run.queue.push({ segments: [...folder.segments, entry.name], trail: [...folder.trail, path.join(real, entry.name)] })
      else if (entry.isSymbolicLink() && entry.name !== SKILL_FILE) links.push(entry.name)
    }
  }
  if (skillFile) await addSkill(run, folder, skillFile)
  for (const name of links) {
    if (run.expired()) { run.scan.truncated = true; return }
    await followLink(run, folder, name)
  }
}

async function followLink(run: RootScan, folder: Folder, name: string): Promise<void> {
  const segments = [...folder.segments, name]
  try {
    const target = await fs.realpath(path.join(folder.trail.at(-1)!, name))
    if (!folder.trail.includes(target) && (await fs.stat(target)).isDirectory()) run.queue.push({ segments, trail: [...folder.trail, target] })
  } catch (error) {
    // 斷掉或自己繞圈的連結，工具也讀不到。
    if (!isMissing(error) && (error as NodeJS.ErrnoException).code !== 'ELOOP') reportUnread(run, segments)
  }
}

export async function scanSkills(roots: readonly SkillRoot[], now: () => number = () => performance.now()): Promise<PluginSkillResult> {
  const scan: Scan = { skills: new Map(), unread: [], truncated: false }
  for (const root of roots) await scanRoot(scan, root, now)
  const skills = [...scan.skills.values()].flatMap(found => found?.skill.locations.length ? [found.skill] : [])
  const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
  skills.sort((a, b) => order(a.name, b.name) || order(a.locations[0]!.path, b.locations[0]!.path))
  return { skills, unread: scan.unread, truncated: scan.truncated }
}

export interface PluginSkillReaderDeps {
  scan(): Promise<PluginSkillResult>
  logError(message: string, error: unknown): void
}

/**
 * 同時只有一次掃描，掃描裡同時只有一個檔案操作：斷線的網路磁碟最多占住一條檔案執行緒，
 * 不會隨呼叫次數增加。
 */
export function createPluginSkillReader({ scan, logError }: PluginSkillReaderDeps) {
  const unavailable = { ok: false as const, error: 'host_unavailable' as const }
  let running: Promise<PluginSkillResult | typeof unavailable> | null = null
  return {
    async list(): Promise<PluginSkillResult | typeof unavailable> {
      running ??= scan()
        .catch((error: unknown) => { logError('Skill scan failed', error); return unavailable })
        .finally(() => { running = null })
      const { promise: late, resolve } = Promise.withResolvers<typeof unavailable>()
      const timer = setTimeout(resolve, SKILL_ANSWER_MS, unavailable)
      try { return await Promise.race([running, late]) } finally { clearTimeout(timer) }
    },
  }
}
