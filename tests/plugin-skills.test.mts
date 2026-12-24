import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test, { type TestContext } from 'node:test'
import type { PluginSkillResult } from '#shared/types/plugin-data.ts'
import { resolveAgentConfigDirs } from '../electron/agent-config-dirs.ts'
import { createPluginSkillReader, parseSkillHeader, scanSkills, SKILL_ANSWER_MS, SKILL_SCAN_LIMITS, skillRoots } from '../electron/plugin-data/skills.ts'
import { tempDirectory } from './support/temp-dir.mts'

const header = (name: string, description = 'about') => `---\nname: ${name}\ndescription: ${description}\n---\nbody\n`

function fixture(t: TestContext, env: Record<string, string> = {}) {
  const home = fs.realpathSync(tempDirectory(t, 'agent-pets-skills-'))
  const at = (name: string) => path.join(home, ...name.split('/'))
  const folder = (name: string) => { fs.mkdirSync(at(name), { recursive: true }); return at(name) }
  const roots = () => skillRoots(home, resolveAgentConfigDirs({
    env: Object.fromEntries(Object.entries(env).map(([key, value]) => [key, value.startsWith('~/') ? at(value.slice(2)) : value])),
    homeDir: home, platform: process.platform, isDirectory: target => fs.existsSync(target),
  }))
  return {
    home, at, folder, roots,
    skill: (name: string, content: string) => { fs.writeFileSync(path.join(folder(name), 'SKILL.md'), content) },
    // Windows 不必有特殊權限就能建立 junction。
    link: (target: string, name: string) => { folder(path.posix.dirname(name)); fs.symlinkSync(at(target), at(name), 'junction') },
    scan: (now?: () => number) => scanSkills(roots(), now),
  }
}

const agentsAt = (result: PluginSkillResult) => Object.fromEntries(result.skills.flatMap(skill => skill.locations
  .map(({ directory, path: place, agents }) => [`${directory}|${place}`, agents.map(({ agent, name }) => `${agent}:${name}`).sort().join(' ')])))

test('each tool sees the folders, depth, hidden names and skill names it really uses', async (t) => {
  const f = fixture(t)
  for (const root of ['.agents', '.claude', '.codex', '.gemini', '.config/opencode']) {
    f.skill(`${root}/skills/one`, header('titled'))
  }
  f.skill('.config/opencode/skill/single', header('single'))
  f.skill('.opencode/skill/own', header('own'))
  f.skill('.opencode/skills/.hidden', header('hidden'))
  f.skill('.agents/skills/slash', header('a:b/c'))
  f.skill('.agents/skills/long', header('n'.repeat(65)))
  f.skill('.agents/skills/hint', `---\nname: hint\ndescription: x: y\nargument-hint: [a] [b]\n---\n`)
  f.skill('.agents/skills/.hidden', header('hidden'))
  f.skill('.agents/skills/a/b/c/d/e/six', header('six'))
  f.skill('.agents/skills/a/b/c/d/e/f/seven', header('seven'))
  f.skill('.config/opencode/skills/.hidden', header('hidden'))
  f.skill('.claude/skills', header('root'))
  f.skill('.gemini/skills/group/deep', header('deep'))
  f.skill('.agents/skills/no-name', '---\ndescription: x\n---\n')
  f.skill('.agents/skills/no-description', '---\nname: quiet\n---\n')
  f.skill('.claude/skills/plain', 'no header\n')
  const result = await f.scan()
  assert.deepEqual(agentsAt(result), {
    '~/.agents/skills|one': 'codex:titled gemini:titled opencode:titled',
    '~/.claude/skills|one': 'claude:one opencode:titled',
    '~/.codex/skills|one': 'codex:titled',
    '~/.gemini/skills|one': 'gemini:titled',
    '~/.config/opencode/skills|one': 'opencode:titled',
    '~/.config/opencode/skill|single': 'opencode:single',
    '~/.opencode/skill|own': 'opencode:own',
    '~/.agents/skills|slash': 'codex:a:b/c gemini:a-b-c opencode:a:b/c',
    '~/.agents/skills|long': `gemini:${'n'.repeat(65)} opencode:${'n'.repeat(65)}`,
    '~/.agents/skills|hint': 'codex:hint gemini:hint',
    '~/.agents/skills|.hidden': 'opencode:hidden',
    '~/.agents/skills|a/b/c/d/e/six': 'codex:six opencode:six',
    '~/.agents/skills|a/b/c/d/e/f/seven': 'opencode:seven',
    '~/.claude/skills|': 'opencode:root',
    '~/.agents/skills|no-name': 'codex:no-name',
    '~/.agents/skills|no-description': 'opencode:quiet',
    '~/.claude/skills|plain': '',
  })
  assert.deepEqual([result.unread, result.truncated], [[], false])
  assert.deepEqual(result.skills.find(skill => skill.name === 'quiet')?.description, null)
  assert.ok(!JSON.stringify(result).includes('body') && !JSON.stringify(result).includes(f.home))
})

test('a file named skill.md counts exactly where the disk opens it as SKILL.md, and never for Codex', async (t) => {
  const f = fixture(t)
  const write = (name: string, file: string, content: string) => fs.writeFileSync(path.join(f.folder(name), file), content)
  write('.agents/skills/lower', 'skill.md', header('lower'))
  write('.claude/skills/lower', 'Skill.md', header('lower-claude'))
  write('.agents/skills/both', 'skill.md', header('other'))
  write('.agents/skills/both', 'SKILL.md', header('both'))
  write('.agents/skills/group/skill.md/inner', 'SKILL.md', header('inner'))
  const opensAnyCase = fs.existsSync(path.join(f.at('.agents/skills/lower'), 'SKILL.md'))
  const result = await f.scan()
  const { '~/.agents/skills|both': both, ...rest } = agentsAt(result)
  // 不分大小寫的磁碟上，第二次寫入的是同一個檔案，檔名仍是 skill.md。
  assert.equal(both, opensAnyCase ? 'gemini:both opencode:both' : 'codex:both gemini:both opencode:both')
  assert.deepEqual(rest, {
    '~/.agents/skills|group/skill.md/inner': 'codex:inner opencode:inner',
    ...opensAnyCase ? {
      '~/.agents/skills|lower': 'gemini:lower opencode:lower',
      '~/.claude/skills|lower': 'claude:lower opencode:lower-claude',
    } : {},
  })
  assert.deepEqual(result.unread, [])
})

test('nothing installed is an empty list, not an error', async (t) => {
  assert.deepEqual(await fixture(t).scan(), { skills: [], unread: [], truncated: false })
})

test('moved folders are labelled by their variable, and an unusable variable claims nothing', async (t) => {
  const moved = fixture(t, { CLAUDE_CONFIG_DIR: '~/c', CODEX_HOME: '~/x', XDG_CONFIG_HOME: '~/g' })
  for (const root of ['c', 'x', 'g/opencode', '.claude', '.codex', '.config/opencode']) moved.skill(`${root}/skills/one`, header('one'))
  assert.deepEqual(agentsAt(await moved.scan()), {
    '~/.claude/skills|one': 'opencode:one',
    '$CLAUDE_CONFIG_DIR/skills|one': 'claude:one',
    '$CODEX_HOME/skills|one': 'codex:one',
    '$XDG_CONFIG_HOME/opencode/skills|one': 'opencode:one',
  })
  const broken = fixture(t, { CLAUDE_CONFIG_DIR: 'relative', CODEX_HOME: '~/missing', GEMINI_CLI_HOME: 'relative' })
  for (const root of ['.claude', '.codex', '.gemini', '.agents']) broken.skill(`${root}/skills/one`, header('one'))
  assert.deepEqual(agentsAt(await broken.scan()), { '~/.claude/skills|one': 'opencode:one', '~/.agents/skills|one': 'opencode:one' })
  const gemini = fixture(t, { GEMINI_CLI_HOME: '~/alt' })
  for (const root of ['.gemini', '.agents', 'alt/.gemini', 'alt/.agents']) gemini.skill(`${root}/skills/one`, header('one'))
  assert.deepEqual(agentsAt(await gemini.scan()), {
    '~/.agents/skills|one': 'codex:one opencode:one',
    '$GEMINI_CLI_HOME/.agents/skills|one': 'gemini:one',
    '$GEMINI_CLI_HOME/.gemini/skills|one': 'gemini:one',
  })
})

test('a link and its target are one skill, copies are two, and loops end', async (t) => {
  const f = fixture(t)
  f.skill('store/shared', header('shared'))
  f.skill('.agents/skills/copy', header('copy'))
  f.skill('.codex/skills/copy', header('copy'))
  f.link('store/shared', '.agents/skills/linked')
  f.link('store/shared', '.claude/skills/other-name')
  f.link('.agents/skills', '.agents/skills/group/loop')
  f.link('.agents/skills', '.gemini/skills')
  f.link('gone', '.codex/skills/broken')
  f.skill('store/target', '---\ndescription: x\n---\n')
  f.link('store/target', '.codex/skills/alias')
  const result = await f.scan()
  assert.deepEqual(result.unread, [])
  assert.equal(result.truncated, false)
  assert.equal(result.skills.filter(skill => skill.name === 'copy').length, 2)
  assert.equal(agentsAt(result)['~/.codex/skills|alias'], 'codex:target')
  const shared = result.skills.filter(skill => skill.name === 'shared')
  assert.equal(shared.length, 1)
  assert.deepEqual(agentsAt({ ...result, skills: shared }), {
    '~/.agents/skills|linked': 'codex:shared gemini:shared opencode:shared',
    '~/.claude/skills|other-name': 'claude:other-name opencode:shared',
    '~/.gemini/skills|linked': 'gemini:shared',
  })
})

test('what cannot be read is named, and never blocks the scan', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t)
  f.skill('.agents/skills/good', header('good'))
  execFileSync('mkfifo', [path.join(f.folder('.agents/skills/pipe'), 'SKILL.md')])
  f.link('.agents/skills/pipe/SKILL.md', '.agents/skills/linked-pipe/SKILL.md')
  f.folder('.agents/skills/directory/SKILL.md')
  if (process.getuid?.() !== 0) {
    f.skill('.agents/skills/locked', header('locked'))
    fs.chmodSync(path.join(f.at('.agents/skills/locked'), 'SKILL.md'), 0)
    fs.chmodSync(f.folder('.gemini/skills'), 0)
    t.after(() => fs.chmodSync(f.at('.gemini/skills'), 0o700))
  }
  const result = await f.scan()
  assert.deepEqual(result.skills.map(skill => skill.name), ['good'])
  const locked = process.getuid?.() === 0 ? [] : ['~/.agents/skills|locked', '~/.gemini/skills|']
  assert.deepEqual(result.unread.map(place => `${place.directory}|${place.path}`).sort(),
    ['~/.agents/skills|linked-pipe', '~/.agents/skills|pipe', ...locked].sort())
})

test('limits stop the scan and say so', async (t) => {
  const f = fixture(t)
  const { places } = SKILL_SCAN_LIMITS
  // 壞掉的也占額度，否則結果的大小沒有上限；別處的技能不受影響。
  for (let index = 0; index <= places; index += 1) f.skill(`.agents/skills/s${index}`, index % 2 ? header(`s${index}`) : '---\nname: [\n---\n')
  for (let index = 0; index <= places; index += 1) f.link('.agents/skills/s1', `.gemini/skills/l${index}`)
  f.skill('.claude/skills/one', header('one'))
  const full = await f.scan(() => 0)
  assert.equal(full.truncated, true)
  assert.equal(full.unread.length + full.skills.flatMap(skill => skill.locations).length, places * 2 + 1)
  assert.equal(full.skills.filter(skill => skill.name === 'one').length, 1)
  let time = 0
  const late = await f.scan(() => { time += 1_000; return time })
  assert.equal(late.truncated, true)
  assert.ok(late.skills.length + late.unread.length < 10)
})

test('front matter that the tools read alike is accepted, anything else is not guessed', () => {
  for (const [text, expected] of [
    [header('a', 'use when: x: y'), { name: 'a', description: 'use when: x: y' }],
    [header('a', '"use when: x"'), { name: 'a', description: 'use when: x' }],
    ['---\r\nname: a\r\ndescription: use: b\r\n---\r\n', { name: 'a', description: 'use: b' }],
    ['---\nname: a\ndescription: >\n  one\n  two\nmetadata:\n  x: 1\n---', { name: 'a', description: 'one two\n' }],
    ['---\nname:\n---\n', {}],
    ['---\n---\n', {}],
    ['no header', {}],
    ['---\nname: a\nmetadata:\n  x: 1\nargument-hint: [a] [b]\n---\n', null],
    ['---\nname: a\nname: b\n---\n', null],
    ['---\nname: [a]\n---\n', null],
    ['---\nname: 12\n---\n', null],
    ['---\nname: a\n', null],
    ['\ufeff---\nname: a\n---\n', null],
    ['---\nname: *a\n---\n', null],
    ['---\nname: a\nglobs: *.ts\n---\n', null],
    ['---\nname: "a\n---\n', null],
    ['---\n- a\n---\n', null],
    [`---\ndescription: ${'x'.repeat(20_000)}`, null],
  ] as const) assert.deepEqual(parseSkillHeader(text), expected && { ...expected, strict: true }, JSON.stringify(text.slice(0, 60)))
  assert.deepEqual(parseSkillHeader('---\nname: a\nargument-hint: [a] [b]\n---\n'), { name: 'a', strict: false })
})

test('hostile headers of the largest readable size are handled quickly', () => {
  const fill = (unit: string) => `---\nname: a\n${unit.repeat(Math.floor(16_000 / unit.length))}\n---\n`
  for (const unit of ['- ', '[', '{a: ', 'a: &x [*x]\n', '? ', 'k: a: b\n', `d: x: ${' '.repeat(500)}`, '"', '!!a ', '\t', '--- \n', 'k: [a] [b]\n', `k: ${'['.repeat(900)}\n`]) {
    const startedAt = performance.now()
    parseSkillHeader(fill(unit))
    assert.ok(performance.now() - startedAt < 2_000, JSON.stringify(unit.slice(0, 10)))
  }
})

test('text from skill files is one clean line of limited length', async (t) => {
  const f = fixture(t)
  f.skill('.claude/skills/x', `---\nname: ${'n'.repeat(300)}\ndescription: "a\\u202Eb\\n\\n\\u0007c <b> \\uD800 ${'😀'.repeat(1_100)}"\n---\n`)
  const [skill] = (await f.scan()).skills
  assert.equal([...skill!.name].length, 128)
  assert.equal([...skill!.description!].length, 1_024)
  f.skill('.claude/skills/x', '---\nname: "\\u202e\\u200b"\n---\n')
  assert.equal((await f.scan()).skills[0]!.name, 'x')
  assert.match(skill!.description!, /^ab c <b> \ufffd 😀+…$/u)
})

test('callers share one scan, a stuck scan is answered but not repeated, and a failure is not remembered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const scans: Array<PromiseWithResolvers<PluginSkillResult>> = []
  const errors: unknown[] = []
  const reader = createPluginSkillReader({
    scan: () => { const next = Promise.withResolvers<PluginSkillResult>(); scans.push(next); return next.promise },
    logError: (_message, error) => { errors.push(error) },
  })
  const empty = { skills: [], unread: [], truncated: false }
  const waiting = [reader.list(), reader.list()]
  t.mock.timers.tick(SKILL_ANSWER_MS)
  assert.deepEqual(await Promise.all(waiting), Array(2).fill({ ok: false, error: 'host_unavailable' }))
  const again = reader.list()
  assert.equal(scans.length, 1)
  scans[0]!.resolve(empty)
  assert.deepEqual(await again, empty)
  const failing = reader.list()
  scans[1]!.reject(new Error('disk'))
  assert.deepEqual(await failing, { ok: false, error: 'host_unavailable' })
  assert.equal(errors.length, 1)
  const recovered = reader.list()
  scans[2]!.resolve(empty)
  assert.deepEqual(await recovered, empty)
})
