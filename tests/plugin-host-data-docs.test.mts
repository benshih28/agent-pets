import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { AppLocale } from '#shared/types/locale.ts'
import { PLUGIN_DATA_READS, PLUGIN_TURN_LIMIT, PLUGIN_USAGE_MAX_DAYS, PLUGIN_USAGE_MAX_HOURS, type PluginQuotaResult, type PluginSkillResult, type PluginTurnCursor, type PluginTurnResult, type PluginUsageQuery, type PluginUsageResult } from '#shared/types/plugin-data.ts'
import { PLUGIN_DATA_READS_PER_MINUTE } from '../electron/plugin-broker.ts'
import type * as docs from '../docs/plugins/agent-pets-plugin.d.ts'
import { createTranslator } from '#shared/i18n.ts'

type Same<A, B> = [A] extends [B] ? [B] extends [A] ? true : false : false
type Api = docs.PluginHostDataApi
// 只在型別檢查時有作用：公開宣告和程式實際的形狀互相可以指派。
const published: {
  usage: Same<Awaited<ReturnType<Api['usage']['list']>>, PluginUsageResult>
  query: Same<Parameters<Api['usage']['list']>[0], PluginUsageQuery>
  quota: Same<Awaited<ReturnType<Api['quota']['get']>>, PluginQuotaResult>
  turns: Same<Awaited<ReturnType<Api['turns']['list']>>, PluginTurnResult>
  skills: Same<Awaited<ReturnType<Api['skills']['list']>>, PluginSkillResult>
  cursor: Same<NonNullable<Parameters<Api['turns']['list']>[0]>, PluginTurnCursor>
  locale: Same<Awaited<ReturnType<Api['locale']['get']>>, AppLocale>
} = { usage: true, query: true, quota: true, turns: true, skills: true, cursor: true, locale: true }

const read = (name: string) => fs.readFileSync(path.join(import.meta.dirname, '../docs/plugins', name), 'utf8')

test('the host data guide states the real limits and the real consent text, in both languages', () => {
  assert.ok(Object.values(published).every(Boolean))
  for (const [locale, suffix] of [['en-US', ''], ['zh-TW', '.zh-TW']] as const) {
    const { t } = createTranslator(() => locale)
    const [guide, permissions, limits] = ['host-data', 'permissions', 'limits'].map(name => read(`${name}${suffix}.md`))
    for (const text of [guide, limits]) {
      for (const limit of [PLUGIN_USAGE_MAX_DAYS, PLUGIN_USAGE_MAX_HOURS, PLUGIN_TURN_LIMIT, PLUGIN_DATA_READS_PER_MINUTE]) assert.match(text, new RegExp(`\\b${limit}\\b`), `${locale} ${limit}`)
    }
    for (const topic of PLUGIN_DATA_READS) {
      const label = t(`pluginPermission${topic[0].toUpperCase()}${topic.slice(1)}` as 'pluginPermissionUsage')
      assert.ok(permissions.includes(`| \`${topic}: true\` | \`${label}\``), `${locale} ${topic}`)
    }
  }
})
