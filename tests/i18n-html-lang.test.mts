import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AGENT_STATES } from '#shared/types/agent.ts'
import { statePresentation } from '../src/utils/agent-state-presentation.ts'

const root = join(import.meta.dirname, '..', 'src')

test('i18n keeps <html lang> in sync with the locale', () => {
  const src = readFileSync(join(root, 'i18n.ts'), 'utf8')
  assert.match(src, /'zh-TW':\s*'zh-TW'/)
  assert.match(src, /'en-US':\s*'en'/)
  assert.match(src, /syncDocumentLang\(next\)/)
})

test('every agent state has a localized aria label in both locales', () => {
  const read = (path: string) => JSON.parse(readFileSync(join(root, '..', 'shared', 'locales', path), 'utf8')) as Record<string, string>
  for (const lang of ['zh-TW', 'en-US']) {
    const d = { ...read(`${lang}.json`), ...read(`pet/${lang}.json`) }
    for (const s of AGENT_STATES) assert.ok(d[statePresentation(s).ariaKey], `${lang} missing state ${s}`)
  }
})
