import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import test from 'node:test'

const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
  .split('\n').filter(file => file && existsSync(file))
const names = new Set(tracked.map(file => basename(file)))
const GUIDES = tracked.filter(file => /^(?:AGENTS\.md|\.agents\/skills\/.*\.md|\.claude\/skills\/.*\.md)$/.test(file))

// 有資料夾的寫法比對路徑結尾，只有檔名的比對檔名；萬用字元與執行期才產生的 JSON 不查。
function isKnown(reference: string): boolean {
  return reference.includes('/')
    ? tracked.some(file => file === reference || file.endsWith(`/${reference.replace(/^(?:\.{1,2}\/)+/, '')}`))
    : names.has(reference)
}

test('developer guides only name source files that exist', () => {
  assert.ok(GUIDES.length > 0)
  const stale = GUIDES.flatMap(guide => [...readFileSync(guide, 'utf8').matchAll(/`([\w./-]+\.(?:ts|mts|mjs|cjs|vue|css))`/g)]
    .map(match => match[1]!)
    .filter(reference => !isKnown(reference))
    .map(reference => `${guide}: ${reference}`))
  assert.deepEqual([...new Set(stale)], [])
})
