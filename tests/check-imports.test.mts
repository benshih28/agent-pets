import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { analyzeImports, applyEdits, canonicalSpecifier, findCycles, mayImport, references } from '../scripts/check-imports.mjs'
import type { TestContext } from 'node:test'
import { tempDirectory } from './support/temp-dir.mts'

function analyze(t: TestContext, files: Record<string, string>) {
  const root = tempDirectory(t, 'check-imports-')
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  return analyzeImports(root, Object.keys(files).filter(file => !file.endsWith('.css')))
}

test('layers only depend on shared, and shared depends on nothing', () => {
  assert.equal(mayImport('electron/main.ts', 'shared/a.ts'), true)
  assert.equal(mayImport('src/a.ts', 'shared/a.ts'), true)
  assert.equal(mayImport('electron/main.ts', 'src/a.ts'), false)
  assert.equal(mayImport('src/a.ts', 'electron/main.ts'), false)
  assert.equal(mayImport('shared/a.ts', 'src/a.ts'), false)
  assert.equal(mayImport('shared/a.ts', 'package.json'), true)
  assert.equal(mayImport('tests/a.test.mts', 'electron/main.ts'), true)
})

test('each (from, to) pair has exactly one spelling', () => {
  assert.equal(canonicalSpecifier('electron/ipc/a.ts', 'shared/types/b.ts'), '#shared/types/b.ts')
  assert.equal(canonicalSpecifier('src/components/A.vue', 'src/utils/b.ts'), '#src/utils/b.ts')
  assert.equal(canonicalSpecifier('shared/types/a.ts', 'shared/utils/b.ts'), '../utils/b.ts')
  assert.equal(canonicalSpecifier('electron/a.ts', 'electron/b.ts'), './b.ts')
  assert.equal(canonicalSpecifier('tests/a.test.mts', 'src/b.ts'), '../src/b.ts')
})

test('references cover static, type, dynamic and re-exported imports, and vue scripts and styles', () => {
  const script = "import a from './a.ts'\nimport type { B } from './b.ts'\nexport { c } from './c.ts'\nvoid import('./d.ts')\nexport * as e from './e.ts'\nexport * from './f.ts'\ntype G = import('./g.ts').G\nconst h = require('./h.ts')\n"
  const specifiers = ['./a.ts', './b.ts', './c.ts', './d.ts', './e.ts', './f.ts', './g.ts', './h.ts']
  assert.deepEqual(references('src/x.ts', script).map(({ specifier }) => specifier).sort(), specifiers)
  const vue = `<script setup lang="ts">\n${script}</script>\n<style scoped src="#src/x.css"></style>\n`
  const found = references('src/X.vue', vue)
  assert.deepEqual(found.map(({ specifier }) => specifier).sort(), ['#src/x.css', ...specifiers].sort())
  for (const { specifier, start, end } of found) assert.equal(vue.slice(start, end), specifier)
})

test('findCycles reports strongly connected files and nothing else', () => {
  const graph = new Map([['a', new Set(['b'])], ['b', new Set(['c'])], ['c', new Set(['b', 'd'])], ['d', new Set<string>()], ['e', new Set(['e'])]])
  assert.deepEqual(findCycles(graph), [['b', 'c'], ['e']])
})

test('analyzeImports reports direction, missing files, impure shared code and spelling', (t) => {
  const { problems, edits } = analyze(t, {
    'shared/pure.ts': "import fs from 'node:fs'\nimport './gone.ts'\n",
    'shared/tokens.css': '',
    'electron/main.ts': "import '../src/view.ts'\nimport '../shared/pure'\nimport css from '#shared/tokens.css?raw'\n",
    'src/view.ts': '',
  })
  assert.deepEqual(problems, [
    'shared/pure.ts: shared 不能依賴套件或 Node 模組（node:fs）',
    'shared/pure.ts: 找不到 ./gone.ts',
    'electron/main.ts: electron 不能 import src/view.ts',
  ])
  assert.deepEqual(edits.map(({ specifier, expected }) => [specifier, expected]), [['../shared/pure', '#shared/pure.ts']])
})

test('rewriting keeps query suffixes and replaces specifiers written with escapes', (t) => {
  const root = tempDirectory(t, 'check-imports-')
  mkdirSync(join(root, 'shared'))
  mkdirSync(join(root, 'electron'))
  writeFileSync(join(root, 'shared/a.ts'), '')
  writeFileSync(join(root, 'electron/x.ts'), "import a from '../sh\\x61red/a.ts?raw'\nexport * as b from '../shared/a'\n")
  applyEdits(root, analyzeImports(root, ['electron/x.ts']).edits)
  assert.equal(readFileSync(join(root, 'electron/x.ts'), 'utf8'), "import a from '#shared/a.ts?raw'\nexport * as b from '#shared/a.ts'\n")
})

test('the command still checks when started through a symlinked path', { skip: process.platform === 'win32' }, (t) => {
  const root = tempDirectory(t, 'check-imports-')
  symlinkSync(process.cwd(), join(root, 'repo'))
  assert.match(execFileSync(process.execPath, [join(root, 'repo/scripts/check-imports.mjs')], { encoding: 'utf8' }), /import check passed/)
})
