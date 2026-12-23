#!/usr/bin/env node
// 專案內 import 的唯一寫法由（來源檔, 目標檔）算出；另外檢查分層方向與循環依賴。加 --write 會改成正確寫法。
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

// 每一層可以 import 的其他層；沒列出的層（tests、scripts、根目錄設定檔）不受方向限制，也不能被產品程式 import。
const LAYER_DEPENDENCIES = {
  shared: [],
  electron: ['shared'],
  src: ['shared'],
}
// 以 `#<層>/` 引用的層，對應 package.json 的 imports；其餘一律用相對路徑。
const ALIASED_FROM = {
  shared: layer => layer !== 'shared',
  src: layer => layer === 'src',
}
const MANIFEST = 'package.json'
const CODE_FILE = /\.(?:ts|mts|mjs|vue)$/
const ALIAS_PATTERN = /^#(\w+)\/(.+)$/

export function layerOf(file) {
  return file.includes('/') ? file.slice(0, file.indexOf('/')) : ''
}

export function canonicalSpecifier(from, to) {
  const layer = layerOf(to)
  if (ALIASED_FROM[layer]?.(layerOf(from))) return `#${to}`
  const path = posix.relative(posix.dirname(from), to)
  return path.startsWith('.') ? path : `./${path}`
}

export function mayImport(from, to) {
  const source = layerOf(from)
  const target = layerOf(to)
  const allowed = LAYER_DEPENDENCIES[source]
  return !allowed || source === target || to === MANIFEST || allowed.includes(target)
}

// 走 AST 而不是 ts.preProcessFile：後者漏掉 `export * as ns from`，也不回報跳脫字元還原前的位置。
function scriptReferences(text, offset = 0) {
  const source = ts.createSourceFile('module.ts', text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS)
  const found = []
  const add = literal => {
    if (literal && ts.isStringLiteralLike(literal)) {
      found.push({ specifier: literal.text, start: offset + literal.getStart(source) + 1, end: offset + literal.end - 1 })
    }
  }
  const visit = node => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier)
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal)
    else if (ts.isExternalModuleReference(node)) add(node.expression)
    else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name) && node.name.text.startsWith('.')) add(node.name)
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) add(node.arguments[0])
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

export function references(file, text) {
  if (!file.endsWith('.vue')) return scriptReferences(text)
  const found = []
  for (const block of text.matchAll(/(<script\b[^>]*>)([\s\S]*?)<\/script>/g)) {
    found.push(...scriptReferences(block[2], block.index + block[1].length))
  }
  for (const style of text.matchAll(/<style\b[^>]*?\ssrc="([^"]+)"/g)) {
    const end = style.index + style[0].length - 1
    found.push({ specifier: style[1], start: end - style[1].length, end })
  }
  return found
}

function resolveSpecifier(root, from, specifier) {
  const alias = ALIAS_PATTERN.exec(specifier)
  if (!alias && !specifier.startsWith('.')) return null
  const base = alias ? posix.join(alias[1], alias[2]) : posix.join(posix.dirname(from), specifier)
  const file = [base, `${base}.ts`, `${base}/index.ts`]
    .find(candidate => existsSync(join(root, candidate)) && statSync(join(root, candidate)).isFile())
  return file ?? { missing: base }
}

/** Tarjan 強連通分量，O(V + E)；只回傳真正的循環。 */
export function findCycles(graph) {
  const index = new Map()
  const low = new Map()
  const stack = []
  const onStack = new Set()
  const cycles = []
  const visit = node => {
    index.set(node, index.size)
    low.set(node, index.get(node))
    stack.push(node)
    onStack.add(node)
    for (const next of graph.get(node) ?? []) {
      if (!index.has(next)) {
        visit(next)
        low.set(node, Math.min(low.get(node), low.get(next)))
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node), index.get(next)))
      }
    }
    if (low.get(node) !== index.get(node)) return
    const component = stack.splice(stack.indexOf(node))
    for (const member of component) onStack.delete(member)
    if (component.length > 1 || graph.get(node)?.has(node)) cycles.push(component.sort())
  }
  for (const node of graph.keys()) if (!index.has(node)) visit(node)
  return cycles
}

export function analyzeImports(root, files) {
  const problems = []
  const edits = []
  const graph = new Map()
  for (const file of files) {
    const targets = new Set()
    graph.set(file, targets)
    for (const { specifier: written, start, end } of references(file, readFileSync(join(root, file), 'utf8'))) {
      const [specifier] = written.split('?') // Vite 的 `?raw` 等後綴不屬於路徑
      const target = resolveSpecifier(root, file, specifier)
      if (target === null) {
        if (layerOf(file) === 'shared') problems.push(`${file}: shared 不能依賴套件或 Node 模組（${specifier}）`)
        continue
      }
      if (typeof target !== 'string') {
        problems.push(`${file}: 找不到 ${specifier}`)
        continue
      }
      targets.add(target)
      if (!mayImport(file, target)) {
        problems.push(`${file}: ${layerOf(file)} 不能 import ${target}`)
        continue
      }
      const expected = canonicalSpecifier(file, target)
      if (specifier !== expected) edits.push({ file, start, end, specifier, expected: expected + written.slice(specifier.length) })
    }
  }
  for (const cycle of findCycles(graph)) problems.push(`循環依賴：${cycle.join(' ↔ ')}`)
  return { problems, edits }
}

export function applyEdits(root, edits) {
  const byFile = Map.groupBy(edits, edit => edit.file)
  for (const [file, fileEdits] of byFile) {
    let text = readFileSync(join(root, file), 'utf8')
    for (const { start, end, expected } of fileEdits.toSorted((a, b) => b.start - a.start)) {
      text = text.slice(0, start) + expected + text.slice(end)
    }
    writeFileSync(join(root, file), text)
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)))
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', 'shared', 'electron', 'src', 'tests', 'scripts', '*.config.mts', '*.config.mjs'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(file => CODE_FILE.test(file) && !file.startsWith('tests/fixtures/plugins/') && existsSync(join(root, file)))
  const { problems, edits } = analyzeImports(root, files)
  const write = process.argv.includes('--write')
  if (write) applyEdits(root, edits)
  else problems.push(...edits.map(({ file, specifier, expected }) => `${file}: '${specifier}' 要寫成 '${expected}'（pnpm fix:imports）`))
  if (problems.length > 0) {
    console.error(`Import check failed:\n${problems.join('\n')}`)
    process.exit(1)
  }
  console.log(write ? `rewrote ${edits.length} imports` : 'import check passed')
}
