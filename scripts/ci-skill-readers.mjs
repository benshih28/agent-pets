#!/usr/bin/env node
// 以真的 Claude Code、Codex、Gemini CLI 與 OpenCode 列出技能，逐項對照 electron/plugin-data/skills.ts 的結果；不需要帳號。
// 用法：ci-skill-readers.mjs --cli <裝了四個 CLI 的目錄>。CI 上用真的家目錄，因為 Windows 的 Codex 不看 USERPROFILE。
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { guard, requireDisposableMachine, ROOT_PREFIX } from './lib/isolated-app.mjs'

const repoRoot = resolve(import.meta.dirname, '..')
const load = file => import(pathToFileURL(join(repoRoot, file)).href)
const { AGENT_CONFIG_DIR_VARIABLES, resolveAgentConfigDirs } = await load('electron/agent-config-dirs.ts')
const { scanSkills, skillRoots } = await load('electron/plugin-data/skills.ts')

const TOOL_TIMEOUT_MS = 60_000
/** 每個資料夾與名稱都帶這個字樣，才分得出工具自己內建的技能。 */
const MARK = 'apx'
const PACKAGES = {
  claude: ['@anthropic-ai/claude-code', 'claude'],
  codex: ['@openai/codex', 'codex'],
  gemini: ['@google/gemini-cli', 'gemini'],
  opencode: ['opencode-ai', 'opencode'],
}

const cliIndex = process.argv.indexOf('--cli')
if (cliIndex < 0 || !process.argv[cliIndex + 1]) throw new Error('pass --cli <directory with the four tools installed>')
const cli = resolve(process.argv[cliIndex + 1])
const useRealHome = Boolean(process.env.CI)
if (useRealHome) requireDisposableMachine('this writes skills into the real home directory')
// Claude Code 會往上層目錄找專案技能，所以工作目錄不能在家目錄底下；Windows 的 TEMP 就在那裡。
const temporary = realpathSync.native(mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), ROOT_PREFIX)))
const home = useRealHome ? realpathSync(homedir()) : join(temporary, 'home')
const work = join(temporary, 'work')
mkdirSync(home, { recursive: true })
mkdirSync(work)

const header = (name, eol = '\n') => ['---', `name: ${name}`, 'description: about', '---', 'body', ''].join(eol)

/** 每個根目錄都放一樣的東西；名稱不重複，因為有些工具同名只留一個。 */
function writeFixture(base, roots, tag) {
  const put = (folder, content, file = 'SKILL.md') => {
    const directory = join(base, ...folder.split('/'))
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, file), content)
  }
  const link = (target, name, type) => {
    mkdirSync(dirname(join(base, name)), { recursive: true })
    symlinkSync(join(base, target), join(base, name), type)
  }
  roots.forEach((root, index) => {
    const id = `${MARK}-${tag}${index}`
    put(`${root}/${id}-plain`, header(`${id}-titled`))
    put(`${root}/.${id}-hidden`, header(`${id}-hidden`))
    put(`${root}/${id}-group/${id}-deep`, header(`${id}-deep`))
    put(`${root}/${id}-group/b/c/d/e/${id}-six`, header(`${id}-six`))
    put(`${root}/${id}-group/b/c/d/e/f/${id}-seven`, header(`${id}-seven`))
    put(`${root}/${id}-lower`, header(`${id}-lower`), 'skill.md')
    put(`${root}/${id}-crlf`, header(`${id}-crlf`, '\r\n'))
    put(`${root}/${id}-bom`, `\ufeff${header(`${id}-bom`)}`)
    put(`${root}/${id}-no-name`, '---\ndescription: x\n---\n')
    put(`${root}/${id}-no-description`, `---\nname: ${id}-quiet\n---\n`)
    put(`${root}/${id}-no-header`, 'text\n')
    put(`${root}/${id}-slash`, header(`${id}:b/c`))
    put(`${root}/${id}-long`, header(`${id}-${'n'.repeat(65)}`))
    put(`${root}/${id}-hint`, `---\nname: ${id}-hint\ndescription: x: y\nargument-hint: [a] [b]\n---\n`)
    put(`${root}/${id}-e\u0301t\u00e9`, header(`${id}-accent`))
    put(`${root}`, header(`${id}-root`))
    put(`store/${id}-target`, header(`${id}-linked`))
    link(`store/${id}-target`, `${root}/${id}-link`, 'junction')
    put(`store/${id}-file`, header(`${id}-filelink`))
    mkdirSync(join(base, root, `${id}-filelink`))
    link(`store/${id}-file/SKILL.md`, `${root}/${id}-filelink/SKILL.md`, 'file')
  })
}

function run(tool, args, env, input) {
  const [name, command] = PACKAGES[tool]
  const directory = join(cli, 'node_modules', ...name.split('/'))
  const { bin } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  const entry = join(directory, typeof bin === 'string' ? bin : bin[command])
  const script = /\.[cm]?js$/.test(entry) || readFileSync(entry).subarray(0, 64).toString('latin1').startsWith('#!/usr/bin/env node')
  const child = spawn(script ? process.execPath : entry, script ? [entry, ...args] : args, { cwd: work, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  return new Promise((done, reject) => {
    let stdout = ''
    let stderr = ''
    const finish = () => { clearTimeout(timer); done({ stdout, stderr }) }
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${tool} did not answer: ${stdout.slice(-500)} ${stderr.slice(-1500)}`)) }, TOOL_TIMEOUT_MS)
    child.once('error', reject)
    child.stderr.on('data', chunk => { stderr += chunk })
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk
      if (input?.isDone(stdout)) { finish(); child.kill('SIGKILL') }
    })
    child.once('close', finish)
    child.stdin.on('error', () => {})
    if (input) child.stdin.write(input.text)
    else child.stdin.end()
  })
}

const jsonLines = text => text.split('\n').flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })

/** 各工具回答 `{ name, file }`；Claude Code 只給名稱。 */
const LISTERS = {
  async claude(env) {
    const { stdout, stderr } = await run('claude', ['-p', 'hi', '--output-format', 'stream-json', '--verbose', '--max-turns', '1'],
      { ...env, ANTHROPIC_API_KEY: 'none', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' }, { text: '', isDone: text => jsonLines(text).some(line => line.subtype === 'init') })
    const init = jsonLines(stdout).find(line => line.subtype === 'init')
    if (!init?.skills) throw new Error(`no skill list: ${stdout.slice(0, 500)} ${stderr.slice(0, 500)}`)
    // 這份清單把 Latin-1 與組合字元寫成 \uXXXX，也不列含空白的名稱（實際上有載入），所以測試資料不用空白。
    return init.skills.map(name => ({ name: name.replace(/\\u([0-9A-F]{4})/g, (_, code) => String.fromCharCode(parseInt(code, 16))), file: null }))
  },
  async codex(env) {
    const request = (id, method, params) => `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`
    const text = request(1, 'initialize', { clientInfo: { name: 'ci', version: '0' } })
      + `${JSON.stringify({ jsonrpc: '2.0', method: 'initialized' })}\n` + request(2, 'skills/list', { cwds: [work], forceReload: true })
    const { stdout, stderr } = await run('codex', ['app-server'], env, { text, isDone: out => jsonLines(out).some(line => line.id === 2) })
    const answer = jsonLines(stdout).find(line => line.id === 2)
    if (!answer?.result) throw new Error(`no skill list: ${stdout.slice(0, 500)} ${stderr.slice(0, 500)}`)
    return answer.result.data.flatMap(entry => entry.skills).map(({ name, path }) => ({ name, file: path }))
  },
  async gemini(env) {
    const { stdout, stderr } = await run('gemini', ['skills', 'list'], env)
    const text = stdout.includes('Location:') ? stdout : stderr
    const found = [...text.matchAll(/^(.+) \[Enabled\].*\r?\n(?:[\s\S]*?)^ {2}Location: +(.+?)\r?$/gm)].map(([, name, file]) => ({ name, file }))
    if (found.length === 0) throw new Error(`no skill list: ${stdout.slice(0, 500)} ${stderr.slice(0, 500)}`)
    return found
  },
  async opencode(env) {
    const { stdout, stderr } = await run('opencode', ['debug', 'skill'], env)
    try { return JSON.parse(stdout).map(({ name, location }) => ({ name, file: location })) } catch { throw new Error(`no skill list: ${stdout.slice(0, 500)} ${stderr.slice(0, 500)}`) }
  },
}

const key = (name, directory) => directory === null ? name : `${name} @ ${realpathSync.native(directory)}`

async function compare(layout, variables) {
  const passthrough = ['PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'USER', 'USERNAME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES']
  const env = {
    ...Object.fromEntries(passthrough.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
    HOME: home, USERPROFILE: home, NO_COLOR: '1', DISABLE_AUTOUPDATER: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', ...variables,
  }
  const roots = skillRoots(home, resolveAgentConfigDirs({
    env: variables, homeDir: home, platform: process.platform, isDirectory: target => existsSync(target) && statSync(target).isDirectory(),
  }))
  const rootPath = new Map(roots.map(root => [root.label, root.path]))
  const directoryOf = place => join(rootPath.get(place.directory), ...place.path.split('/'))
  const scan = await scanSkills(roots)
  if (scan.truncated) throw new Error('the scan was truncated')
  const undecided = new Set(scan.unread.map(place => realpathSync.native(directoryOf(place))))
  const undecidedNames = new Set([...undecided].map(directory => basename(directory)))

  return Promise.all(Object.keys(PACKAGES).map(async tool => {
    const listed = (await LISTERS[tool](env)).filter(({ name, file }) => name.includes(MARK) || file?.includes(MARK))
    const skipped = []
    const actual = new Set(listed.flatMap(({ name, file }) => {
      const directory = file === null ? null : dirname(file)
      const unknown = directory === null ? undecidedNames.has(name) : undecided.has(realpathSync.native(directory))
      if (unknown) skipped.push(name)
      return unknown ? [] : [key(name, directory)]
    }))
    const expected = new Set(scan.skills.flatMap(skill => skill.locations.flatMap(place => place.agents
      .filter(({ agent }) => agent === tool).map(({ name }) => key(name, tool === 'claude' ? null : directoryOf(place))))))
    return {
      layout, tool, agreed: [...actual].filter(item => expected.has(item)).length,
      onlyTool: [...actual].filter(item => !expected.has(item)).sort(), onlyScan: [...expected].filter(item => !actual.has(item)).sort(), skipped: skipped.sort(),
    }
  }))
}

const created = []
const close = () => {
  for (const directory of [...created.splice(0), temporary]) rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
const disarm = guard(close, { watchdogMs: 5 * 60_000, onWatchdog: () => console.error('SKILLS FAIL: watchdog fired') })

const results = []
try {
  const inHome = ['.agents/skills', '.claude/skills', '.codex/skills', '.gemini/skills', '.config/opencode/skill', '.config/opencode/skills', '.opencode/skill', '.opencode/skills']
  for (const root of [...inHome, 'store']) {
    if (existsSync(join(home, root))) throw new Error(`${join(home, root)} already exists; this needs a clean home directory`)
    created.push(join(home, root))
  }
  writeFixture(home, inHome, 'h')
  const moved = join(temporary, 'moved')
  writeFixture(moved, ['claude/skills', 'codex/skills', 'gemini/.gemini/skills', 'gemini/.agents/skills', 'xdg/opencode/skills'], 'm')
  results.push(...await compare('default', {}))
  results.push(...await compare('moved', Object.fromEntries(AGENT_CONFIG_DIR_VARIABLES.map(name => [name, join(moved, { CLAUDE_CONFIG_DIR: 'claude', CODEX_HOME: 'codex', GEMINI_CLI_HOME: 'gemini', XDG_CONFIG_HOME: 'xdg' }[name])]))))
} finally {
  disarm()
  close()
}

const versions = Object.fromEntries(Object.entries(PACKAGES).map(([tool, [name]]) => [tool, JSON.parse(readFileSync(join(cli, 'node_modules', ...name.split('/'), 'package.json'), 'utf8')).version]))
const table = [`### skills ${process.platform}/${process.arch}`, '| 位置 | 工具 | 一致 | 只有工具列出 | 只有我們列出 | 我們標為讀不懂、工具有列 |', '|---|---|---|---|---|---|']
for (const row of results) {
  table.push(`| ${row.layout} | ${row.tool} ${versions[row.tool]} | ${row.agreed} | ${row.onlyTool.length} | ${row.onlyScan.length} | ${row.skipped.length} |`)
  for (const item of row.onlyTool) console.log(`SKILLS DIFF ${row.layout}/${row.tool}: only the tool lists ${item}`)
  for (const item of row.onlyScan) console.log(`SKILLS DIFF ${row.layout}/${row.tool}: only skills.ts lists ${item}`)
}
console.log(table.join('\n'))
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table.join('\n')}\n`)
if (results.some(row => row.agreed === 0 || row.onlyTool.length + row.onlyScan.length > 0)) process.exitCode = 1
