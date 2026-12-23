import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { parsePluginManifest } from '../electron/plugin-manifest.ts'
import { PluginRegistry } from '../electron/plugin-registry.ts'
import { PluginUiMessageGuard } from '../electron/plugin-ui-messages.ts'
import {
  AI_GROUPS,
  MAX_RETIREMENTS,
  PACKED_UPDATES_VERSION,
  PACKED_VALUE_FIELDS,
  PARSER_VERSION,
  SOURCE_DEFINITIONS,
  extractRetirements,
  localDateKey,
  sortUpdates,
  packUpdates,
  unpackUpdates,
  parseDatedMarkdown,
  parseGithubReleases,
  parseXProfile,
  parseXSelfReplies,
  withVersionComparisons,
  isGithubReleasePath,
} from '../update-radar/plugin/dist/core.js'
import plugin, {
  compareVersions,
  createUpdateRadarRuntime,
  fitStateToMessageBudget,
  storedStateFor,
  knownIdsAfterFit,
  notificationEntries,
  parseCodexResetsStatus,
  parseOpenAiChangelog,
  aiSettingsFrom,
} from '../update-radar/plugin/dist/main.js'

const pluginRoot = path.resolve('update-radar/plugin')
const FIXED_NOW = Date.parse('2026-10-28T08:00:00Z')

function panelFunctionSource(name: string) {
  const source = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  let start = source.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, `missing panel function ${name}`)
  if (source.slice(start - 6, start) === 'async ') start -= 6
  const end = source.indexOf('\n}\n', start)
  assert.notEqual(end, -1, `unterminated panel function ${name}`)
  const body = source.slice(start, end + 2)
  // groupKey、safeSourceUrl 依來源定義判斷；面板從 dist/core.js 匯入，這裡帶進同一份定義、共用的判斷與面板上推算的常數。
  if (name !== 'groupKey' && name !== 'safeSourceUrl') return body
  const definitions = `const SOURCE_DEFINITIONS = ${JSON.stringify(SOURCE_DEFINITIONS)}\nconst SOURCE_BY_ID = new Map(SOURCE_DEFINITIONS.map(source => [source.id, source]))`
  if (name === 'groupKey') return `${definitions}\n${body}`
  const line = source.match(/^const GITHUB_RELEASE_REPOS = .*$/m)?.[0]
  assert.ok(line, 'missing GITHUB_RELEASE_REPOS')
  return `${definitions}\n${isGithubReleasePath.toString()}\n${line}\n${body}`
}

function codexResetPayload(options: {
  id?: string, resetType?: string, announcedAt?: string, lastResetAt?: string, text?: string,
  scheduledReset?: unknown, total?: number, sourceUrl?: string, sourceType?: string,
} = {}) {
  const id = options.id ?? '2115330127886463244'
  const announcedAt = options.announcedAt ?? '2026-10-28T06:29:38.000Z'
  const numericId = id.match(/\d+$/)?.[0] ?? '2115330127886463244'
  const sourceUrl = options.sourceUrl ?? (id.startsWith('observed-') ? undefined : `https://x.com/thsottiaux/status/${numericId}`)
  return {
    data: {
      latest_reset: {
        id,
        reset_type: options.resetType ?? 'regular',
        announced_at: announcedAt,
        text: options.text ?? 'And it\'s done.',
        source: { type: options.sourceType ?? (id.startsWith('observed-') ? 'observed' : 'x_post'), author: 'thsottiaux', ...(sourceUrl ? { url: sourceUrl } : {}) },
      },
      scheduled_reset: options.scheduledReset ?? null,
      active_watch: null,
      stats: { total: options.total ?? 69, last_reset_at: options.lastResetAt ?? announcedAt, days_since_last: 0, avg_interval_days: 6 },
    },
    meta: { api_version: 'v1', generated_at: '2026-10-28T08:00:00.000Z' },
  }
}

const geminiChangelogMarkdown = `> ## AI Agent Context
> - Full documentation index: https://aistudio.google.com/llms.txt

# Release notes

## October 27, 2026 {#10-27-2026}

*   **Gemini Example (\`gemini-example\`) generally available (GA)**: Released
    Gemini Example. It replaces older models that are no longer available.

*   **Gemini Old deprecation**: \`gemini-old\` is deprecated and shuts down on
    November 30, 2026.

## October 20, 2026 {#10-20-2026}

*   **Batch API file inputs**: Added file inputs to the Batch API.
`

function geminiRelease(tag: string, publishedAt: string, lines: string[], prerelease = false) {
  return {
    tag_name: tag,
    published_at: publishedAt,
    prerelease,
    draft: false,
    html_url: `https://github.com/google-gemini/gemini-cli/releases/tag/${tag}`,
    body: ['## What\'s Changed', ...lines.map(line => `* ${line}`), '', '## New Contributors', '* @someone made their first contribution in https://github.com/google-gemini/gemini-cli/pull/1', '', '**Full Changelog**: https://github.com/google-gemini/gemini-cli/compare/v0.1.0...v0.2.0'].join('\n'),
  }
}

const geminiCliReleases = JSON.stringify([
  geminiRelease('v0.3.0-nightly.20261027.gabc1234', '2026-10-27T01:00:00Z', ['feat(cli): nightly only change by @a in https://github.com/google-gemini/gemini-cli/pull/9'], true),
  geminiRelease('v0.2.0', '2026-10-26T20:00:00Z', [
    'feat(cli): add a /resume command by @a in https://github.com/google-gemini/gemini-cli/pull/3',
    'fix(core): stop retries on abort by @b in https://github.com/google-gemini/gemini-cli/pull/4',
    'chore(deps): update dependencies by @c in https://github.com/google-gemini/gemini-cli/pull/5',
  ]),
  geminiRelease('v0.1.1', '2026-10-20T20:00:00Z', [
    'fix(patch): cherry-pick 34a994f to release/v0.1.0-pr-1 to patch version v0.1.0 and create version 0.1.1 by @gemini-cli-robot in https://github.com/google-gemini/gemini-cli/pull/6',
  ]),
])

const baselineMarkdown = `
## October, 2026

### Oct 20

Feature · API: v1/responses

You can now choose 12-hour prompt caching in the API.
`

const updatedMarkdown = `
## October, 2026

### Oct 27

Fix · Model: gpt-example

Fixed image input handling for \`gpt-example\`.

### Oct 20

Feature · API: v1/responses

You can now choose 12-hour prompt caching in the API.
`

const bulkUpdatedMarkdown = `
## October, 2026

### Oct 28
Added the first new API feature.

### Oct 27
Improved the second API feature.

### Oct 26
Fixed the third API feature.

### Oct 25
Deprecated the fourth API feature.

### Oct 20
Feature · API: v1/responses

You can now choose 12-hour prompt caching in the API.
`

const anthropicMarkdown = `
## October 27, 2026

- Improved prompt caching for the Messages API.
- Added a new Claude model snapshot.
`

const githubReleases = JSON.stringify([
  {
    tag_name: 'v2.1.0',
    published_at: '2026-10-27T04:00:00Z',
    html_url: 'https://github.com/anthropics/claude-code/releases/tag/v2.1.0',
    body: '- Added session restore.\n- Fixed terminal rendering.',
  },
  {
    tag_name: 'v2.0.0',
    published_at: '2026-10-20T04:00:00Z',
    html_url: 'https://github.com/anthropics/claude-code/releases/tag/v2.0.0',
    body: '- Added plugin support.',
  },
])

function profilePost(id: string, timestamp: string, text: string) {
  return `<div data-href="/thsottiaux/status/${id}"><span>@thsottiaux</span><script>"timestamp":${Date.parse(timestamp)}</script><div class="text-body whitespace-pre-wrap wrap-break-word">${text}</div></div>`
}

function profileHtml(posts: string[]) {
  return `<html><main aria-label="@thsottiaux">${posts.join('')}</main></html>`
}

function conversationTweet({ id, timestamp, text, replyToId }: { id: string, timestamp: string, text: string, replyToId: string }) {
  return {
    rest_id: id,
    result: {
      rest_id: id,
      core: { user_results: { result: { core: { screen_name: 'thsottiaux' } } } },
      details: { created_at_ms: Date.parse(timestamp), full_text: text },
      reply_to_results: { rest_id: replyToId },
      reply_to_user_results: { result: { core: { screen_name: 'thsottiaux' } } },
    },
  }
}

function conversationHtml(rootId: string, tweets: unknown[]) {
  const payload = {
    data: { threaded_conversation_with_injections_v2: { instructions: [{
      entries: tweets.map(tweetResults => ({ content: { content: { tweet_results: tweetResults } } })),
    }] } },
  }
  return `<html>${rootId}<script>value:${JSON.stringify(JSON.stringify(payload))}</script></html>`
}

// 設定變更與排隊的同步都不回傳 promise 給宿主；等到條件成立，而不是固定等幾輪。
async function waitFor(condition: () => boolean, label: string) {
  for (let index = 0; index < 2000; index += 1) {
    if (condition()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.fail(`timed out waiting for ${label}`)
}

function createApiFixture() {
  const storage = new Map<string, unknown>()
  const notifications: Array<Record<string, unknown>> = []
  const panelMessages: Array<Record<string, unknown>> = []
  const logs: Array<unknown[]> = []
  const failures = new Set<string>()
  const fetchCalls: Array<{ url: string, headers: Record<string, string> }> = []
  const responses = new Map<string, { status: number, headers: Record<string, string>, body: string }>()
  const responseHeaders = new Map<string, Record<string, string>>()
  const uiGuard = new PluginUiMessageGuard()
  const uiMessageRejections: Array<{ type: unknown, error: string }> = []
  let openAiBody = baselineMarkdown
  let githubBody = githubReleases
  let geminiApiBody = geminiChangelogMarkdown
  let geminiCliBody = geminiCliReleases
  let codexStatus: unknown = codexResetPayload()
  let xProfileBody = profileHtml([profilePost('2113000000000000000', '2026-10-27T08:00:00Z', 'Yesterday.')])
  let nowMs = FIXED_NOW
  let panelHandler: ((message: any) => Promise<void>) | null = null
  let scheduled: { seconds: number, callback: () => void } | null = null
  let fetchGate: Promise<void> | null = null
  let settings: Record<string, unknown> = { showOpenAi: true, showClaude: true, showGemini: true }
  let settingsHandler: ((value: Record<string, unknown>) => void) | null = null

  const api = {
    settings: {
      async get() { return structuredClone(settings) },
      onChange(handler: (value: Record<string, unknown>) => void) {
        settingsHandler = handler
        return () => {}
      },
    },
    storage: {
      async get(key: string) {
        return storage.has(key) ? { found: true, value: storage.get(key) } : { found: false, value: undefined }
      },
      async set(key: string, value: unknown) {
        storage.set(key, structuredClone(value))
        return { stored: true as const }
      },
    },
    net: {
      async fetch(url: string, options: { headers?: Record<string, string> } = {}) {
        fetchCalls.push({ url, headers: structuredClone(options.headers ?? {}) })
        const gate = fetchGate
        if (gate) await gate
        if (responses.has(url)) return structuredClone(responses.get(url))
        if (failures.has(url)) return { status: 503, headers: {}, body: 'unavailable' }
        if (url === 'https://aistudio.google.com/docs/changelog.md') return { status: 200, headers: structuredClone(responseHeaders.get(url) ?? {}), body: geminiApiBody }
        if (url.endsWith('/changelog.md')) return { status: 200, headers: structuredClone(responseHeaders.get(url) ?? {}), body: openAiBody }
        if (url.endsWith('/deprecations.md')) return { status: 200, headers: structuredClone(responseHeaders.get(url) ?? {}), body: baselineMarkdown }
        if (url.includes('release-notes/overview.md')) return { status: 200, headers: structuredClone(responseHeaders.get(url) ?? {}), body: anthropicMarkdown }
        if (url.includes('model-deprecations.md')) return { status: 200, headers: structuredClone(responseHeaders.get(url) ?? {}), body: anthropicMarkdown }
        if (url.startsWith('https://api.github.com/repos/google-gemini/gemini-cli/')) return { status: 200, headers: structuredClone(responseHeaders.get(url) ?? {}), body: geminiCliBody }
        if (url.startsWith('https://api.github.com/')) return { status: 200, headers: structuredClone(responseHeaders.get(url) ?? {}), body: githubBody }
        if (url === 'https://codex-resets.com/api/v1/status') return { status: 200, headers: structuredClone(responseHeaders.get(url) ?? {}), body: JSON.stringify(codexStatus) }
        if (url === 'https://x.com/thsottiaux') {
          return { status: 200, headers: structuredClone(responseHeaders.get(url) ?? {}), body: xProfileBody }
        }
        const conversation = /^https:\/\/x\.com\/thsottiaux\/status\/(\d+)$/.exec(url)
        if (conversation) return { status: 200, headers: structuredClone(responseHeaders.get(url) ?? {}), body: conversationHtml(conversation[1], []) }
        throw new Error(`unexpected_url:${url}`)
      },
    },
    feed: {
      async notify(item: Record<string, unknown>) {
        // 與 App 的 PluginFeedController 相同：只接受 normal／low。
        if (item.priority !== undefined && item.priority !== 'normal' && item.priority !== 'low') throw new Error('invalid_request')
        notifications.push(item)
        return { itemId: `item-${notifications.length}`, delivery: 'center' as const }
      },
    },
    ui: {
      async postMessage(message: Record<string, unknown>) {
        const error = uiGuard.consume('update-radar', 'worker-to-panel', message)
        if (error) {
          uiMessageRejections.push({ type: message.type, error })
          throw new Error(error)
        }
        panelMessages.push(structuredClone(message))
        return { delivered: true }
      },
      onMessage(handler: (message: unknown) => Promise<void>) {
        panelHandler = handler
        return () => {}
      },
    },
    schedule: {
      every(seconds: number, callback: () => void) {
        scheduled = { seconds, callback }
        return () => {}
      },
    },
    log: {
      async warn(...values: unknown[]) {
        logs.push(values)
        return { logged: true as const }
      },
    },
  }

  return {
    api,
    failures,
    logs,
    notifications,
    fetchCalls,
    panelMessages,
    uiMessageRejections,
    storage,
    now: () => nowMs,
    setNow: (value: string) => { nowMs = Date.parse(value) },
    getPanelHandler: () => panelHandler,
    setSettings: (value: Record<string, unknown>) => { settings = { ...settings, ...value } },
    // 宿主在使用者儲存設定後才通知；worker 不回傳 promise，所以等幾輪事件讓抓取跑完。
    async changeSettings(value: Record<string, unknown>) {
      settings = { ...settings, ...value }
      settingsHandler?.(structuredClone(settings))
      for (let index = 0; index < 50; index += 1) await new Promise(resolve => setImmediate(resolve))
    },
    getScheduled: () => scheduled,
    setOpenAiBody: (value: string) => { openAiBody = value },
    setGithubBody: (value: string) => { githubBody = value },
    setGeminiApiBody: (value: string) => { geminiApiBody = value },
    setGeminiCliBody: (value: string) => { geminiCliBody = value },
    setCodexStatus: (value: unknown) => { codexStatus = structuredClone(value) },
    setXProfileBody: (value: string) => { xProfileBody = value },
    setResponseHeaders: (url: string, headers: Record<string, string>) => { responseHeaders.set(url, structuredClone(headers)) },
    setResponse: (url: string, response: { status: number, headers?: Record<string, string>, body?: string }) => {
      responses.set(url, { status: response.status, headers: structuredClone(response.headers ?? {}), body: response.body ?? '' })
    },
    pauseFetches() {
      let release!: () => void
      fetchGate = new Promise<void>(resolve => { release = resolve })
      return () => {
        fetchGate = null
        release()
      }
    },
  }
}

test('Update Radar complete manifest passes validation with least-privilege hosts', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'))
  const parsed = parsePluginManifest(manifest)
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.error)
  assert.deepEqual(parsed.ok ? parsed.manifest.permissions.network?.hosts : [], [
    'aistudio.google.com', 'api.github.com', 'codex-resets.com', 'developers.openai.com', 'platform.claude.com', 'x.com',
  ])
  assert.deepEqual(parsed.ok ? parsed.manifest.permissions.links?.hosts : [], [
    'aistudio.google.com', 'codex-resets.com', 'developers.openai.com', 'github.com', 'platform.claude.com', 'x.com',
  ])
  assert.equal(parsed.ok ? 'quota' in parsed.manifest.permissions : true, false)
  assert.equal(parsed.ok ? parsed.manifest.permissions.schedule?.minIntervalSec : null, 300)

  for (const relative of ['plugin.json', 'dist/main.js', 'dist/core.js', 'ui/index.html', 'ui/panel.js', 'ui/panel.css']) {
    assert.equal(fs.existsSync(path.join(pluginRoot, relative)), true, relative)
  }
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const workerSource = fs.readFileSync(path.join(pluginRoot, 'dist/main.js'), 'utf8')
  assert.match(panelSource, /api\.links\.openExternal\(sourceUrl\)/)
  assert.match(workerSource, /const isXPost = definition\?\.kind === 'x-public-profile'/)
  assert.match(workerSource, /`\$\{definition\.label\} 發了新\$\{update\.postKind === 'self-reply' \? '續文' : '貼文'\}`/)
  assert.doesNotMatch(panelSource, /window\.open|location\s*=|innerHTML/)
  assert.doesNotMatch(workerSource, /timeZone\s*:\s*['"]Asia\/Taipei['"]/)
  assert.match(workerSource, /https:\/\/codex-resets\.com\/api\/v1\/status/)
  assert.match(panelSource, /appendText\(row, 'a', 'codex-source-link', 'codex-resets\.com'\)/)
  assert.match(panelSource, /codex-resets\.com\//)
  assert.match(fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8'), /codex-source-link:focus-visible/)
})

test('Update Radar heatmap separates official activity from today’s @thsottiaux posts', () => {
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.match(markup, /id="heat-disclosure-host" class="heat-section"/)
  assert.match(markup, /每格是當天官方更新數；Claude Code 每版、Platform 每天各算 1 則，不含 X 貼文/)
  assert.match(markup, /需留意/)
  assert.match(markup, /id="x-summary"[^>]*type="button"/)
  assert.match(panelSource, /function isXPost\(update\)/)
  assert.match(panelSource, /const officialUpdates = updates\.filter\(update => !isXPost\(update\)\)/)
  assert.match(panelSource, /isXPost\(update\) && heatDateKey\(update\) === todayKey/)
  assert.match(panelSource, /title: '每日更新熱度 · 近 26 週'/)
  assert.match(panelSource, /open: state\.disclosures\.get\(heatDisclosureId\) === true/)
  assert.match(panelSource, /meta: state\.day \? `已選 \$\{month\}\/\$\{day\}` : ''/)
  assert.match(panelSource, /postKind === 'root'/)
  assert.match(panelSource, /postKind === 'self-reply'/)
  assert.match(panelSource, /elements\.provider\.value = 'x'/)
  assert.match(panelSource, /scrollIntoView/)
  assert.match(styles, /\.x-summary:focus-visible/)
})

test('Update Radar panel copy avoids internal terms and longer labels', () => {
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const internalCopy = /背景插件|退避|自我回文|快速判讀|需要留意/
  assert.doesNotMatch(markup, internalCopy)
  assert.doesNotMatch(panelSource, internalCopy)
})

test('Update Radar official previews drop a leading copy of the title', () => {
  const textAfterTitle = runInNewContext(`(${panelFunctionSource('textAfterTitle')})`) as (title: unknown, text: unknown) => string
  assert.equal(textAfterTitle('Claude Code v2.1.312', 'Claude Code v2.1.312 — Fixed the resume picker.'), 'Fixed the resume picker.')
  assert.equal(textAfterTitle('New  Responses API', 'new responses\napi: streaming tool calls'), 'streaming tool calls')
  assert.equal(textAfterTitle('GPT-5.1 (preview)', 'GPT-5.1 (preview).'), '')
  assert.equal(textAfterTitle('Model deprecations', 'Older snapshots retire on 2026-12-01.'), 'Older snapshots retire on 2026-12-01.')
  assert.equal(textAfterTitle('Release', undefined), '')
})

test('Update Radar shows a clipped single-paragraph update once instead of title plus repeat', () => {
  const officialHeadline = runInNewContext(`(() => { ${panelFunctionSource('textAfterTitle')}
${panelFunctionSource('collapsedWhitespace')}
return ${panelFunctionSource('officialHeadline')} })()`) as (update: unknown) => { headline: string; previewText: string }
  const full = 'Added idle compaction to VS Code and Claude Desktop\'s Code tab: a 200K+ token conversation left idle is summarized, and the summary is used on your next message if the prompt cache has expired'
  assert.deepEqual({ ...officialHeadline({ title: `${full.slice(0, 179).trimEnd()}…`, summary: full }) }, { headline: full, previewText: '' })
  assert.deepEqual({ ...officialHeadline({ title: 'Fixed claude -p exiting with code 0', summary: 'Fixed claude -p exiting with code 0' }) }, { headline: 'Fixed claude -p exiting with code 0', previewText: '' })
  assert.deepEqual({ ...officialHeadline({ title: 'New  Responses API', summary: 'New Responses API. Streaming tool calls.' }) }, { headline: 'New  Responses API', previewText: 'Streaming tool calls.' })
  assert.deepEqual({ ...officialHeadline({ title: 'Model update…', summary: 'Different text entirely.' }) }, { headline: 'Model update…', previewText: 'Different text entirely.' })
  assert.deepEqual({ ...officialHeadline({ title: '', summary: '' }) }, { headline: '未命名更新', previewText: '' })
})

test('Update Radar heatmap days filter the list to that day of official updates', () => {
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const dayLabel = runInNewContext(`(${panelFunctionSource('dayLabel')})`) as (key: string) => string
  assert.equal(dayLabel('2026-10-28'), '10/28（三）')
  assert.equal(dayLabel('2026-11-01'), '11/1（日）')
  // 日期篩選只留下官方更新，且只對有更新的格子提供按鈕。
  assert.match(panelFunctionSource('matchesFilters'), /state\.day && \(isXPost\(update\) \|\| heatDateKey\(update\) !== state\.day\)/)
  assert.match(panelFunctionSource('renderHeatmap'), /if \(count\) \{[^}]*heat-cell-button[^}]*aria-pressed/s)
  assert.match(panelFunctionSource('selectDay'), /state\.day = state\.day === key \? null : key/)
  assert.match(panelFunctionSource('appliedFilterCount'), /state\.day/)
  assert.match(panelSource, /elements\.xSummary\.addEventListener\('click', \(\) => applyOverviewView\('x'\)\)/)
  assert.match(panelFunctionSource('applyOverviewView'), /view === 'x'[\s\S]*elements\.provider\.value = 'x'/)
  assert.match(panelSource, /elements\.updates\.scrollIntoView\?\.\(\{ block: 'start' \}\)/)
  assert.doesNotMatch(panelSource, /scrollToUpdates/)
  assert.match(markup, /id="day-filter" class="day-filter" hidden/)
  assert.match(markup, /id="day-filter-clear"[^>]*type="button"/)
})

test('overview navigation applies independent filter views and reports cleared filters only when needed', () => {
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const applySource = [
    'appliedFilterCount', 'clearUpdateFilters', 'applyOverviewView',
  ].map(panelFunctionSource).join('\n')
  const createHarness = (filters: Record<string, string | boolean | null> = {}) => {
    const state = { day: null as string | null, attentionOnly: false }
    const scrolls: unknown[] = []
    const statusCalls: unknown[][] = []
    const activations: Array<{ id: string; force: boolean; hasAfterRestore: boolean }> = []
    const elements = {
      search: { value: '' },
      provider: { value: '' },
      category: { value: '' },
      changeType: { value: '' },
      updates: { scrollIntoView: (options: unknown) => scrolls.push(options) },
    }
    if (typeof filters.search === 'string') elements.search.value = filters.search
    if (typeof filters.provider === 'string') elements.provider.value = filters.provider
    if (typeof filters.category === 'string') elements.category.value = filters.category
    if (typeof filters.changeType === 'string') elements.changeType.value = filters.changeType
    if (typeof filters.day === 'string') state.day = filters.day
    if (typeof filters.attentionOnly === 'boolean') state.attentionOnly = filters.attentionOnly
    const apply = runInNewContext(`(() => { ${applySource}\nreturn applyOverviewView })()`, {
      state,
      elements,
      setGlobalStatus: (...args: unknown[]) => statusCalls.push(args),
      activateTab: (id: string, options: { force: boolean; afterRestore?: () => void }) => {
        activations.push({ id, force: options.force, hasAfterRestore: typeof options.afterRestore === 'function' })
        options.afterRestore?.()
      },
    }) as (view: 'attention' | 'x' | 'all') => void
    return { state, elements, scrolls, statusCalls, activations, apply }
  }

  const attention = createHarness({
    search: '@thsottiaux', provider: 'x', day: '2026-11-04', category: 'feature', changeType: 'deprecated',
  })
  attention.apply('attention')
  assert.equal(attention.elements.search.value, '')
  assert.equal(attention.elements.provider.value, '')
  assert.equal(attention.elements.category.value, '')
  assert.equal(attention.elements.changeType.value, '')
  assert.equal(attention.state.day, null)
  assert.equal(attention.state.attentionOnly, true)
  assert.deepEqual(attention.statusCalls.map(call => call[0]), ['已清除先前的篩選'])
  assert.deepEqual(attention.activations, [{ id: 'updates', force: true, hasAfterRestore: false }])

  const x = createHarness({ search: 'Claude Code', provider: 'anthropic', day: '2026-11-04', category: 'feature', attentionOnly: true })
  x.apply('x')
  assert.equal(x.elements.search.value, '')
  assert.equal(x.elements.provider.value, 'x')
  assert.equal(x.elements.category.value, '')
  assert.equal(x.elements.changeType.value, '')
  assert.equal(x.state.day, null)
  assert.equal(x.state.attentionOnly, false)
  assert.equal(x.scrolls.length, 1)
  assert.equal((x.scrolls[0] as { block: string }).block, 'start')
  assert.deepEqual(x.statusCalls.map(call => call[0]), ['已清除先前的篩選'])
  assert.deepEqual(x.activations, [{ id: 'updates', force: true, hasAfterRestore: true }])

  for (const entryPoint of ['overviewCountButton', 'overviewAllUpdates']) {
    const all = createHarness({
      search: 'Tibo', provider: 'x', day: '2026-11-04', category: 'feature', changeType: 'added', attentionOnly: true,
    })
    all.apply('all')
    assert.equal(all.elements.search.value, '', `${entryPoint} clears search`)
    assert.equal(all.elements.provider.value, '', `${entryPoint} clears provider`)
    assert.equal(all.elements.category.value, '', `${entryPoint} clears category`)
    assert.equal(all.elements.changeType.value, '', `${entryPoint} clears change type`)
    assert.equal(all.state.day, null, `${entryPoint} clears day`)
    assert.equal(all.state.attentionOnly, false, `${entryPoint} clears attention-only`)
    assert.deepEqual(all.statusCalls.map(call => call[0]), ['已清除先前的篩選'])
  }

  const unfiltered = createHarness()
  unfiltered.apply('all')
  assert.equal(unfiltered.statusCalls.length, 0, 'an empty starting view does not show a cleared-filter message')

  assert.match(panelSource, /elements\.overviewCountButton\.addEventListener\('click', \(\) => applyOverviewView\('all'\)\)/)
  assert.match(panelSource, /elements\.overviewAttentionButton\.addEventListener\('click', \(\) => applyOverviewView\('attention'\)\)/)
  assert.match(panelSource, /elements\.overviewAllUpdates\.addEventListener\('click', \(\) => applyOverviewView\('all'\)\)/)
  assert.match(panelSource, /elements\.xSummary\.addEventListener\('click', \(\) => applyOverviewView\('x'\)\)/)
  assert.match(panelFunctionSource('renderOverviewAlerts'), /button\.addEventListener\('click', \(\) => \{\s*applyOverviewView\('attention'\)/)
  assert.doesNotMatch(panelFunctionSource('applyOverviewView'), /postMessage|storage\.get/)
  assert.match(panelFunctionSource('renderUpdatesTab'), /renderFilterControls\(\)[\s\S]*renderHeatmap\(\)[\s\S]*renderUpdates\(\)/)
})

test('overview highlight navigation keeps filters when they still show the target', () => {
  const state = { day: '2026-11-04', attentionOnly: true }
  const elements = {
    search: { value: 'target' },
    provider: { value: 'openai' },
    category: { value: 'feature' },
    changeType: { value: 'improved' },
  }
  const statusCalls: unknown[][] = []
  const source = [
    'clearUpdateFilters', 'goToOverviewHighlight',
  ].map(panelFunctionSource).join('\n')
  const navigate = runInNewContext(`(() => { ${source}\nreturn goToOverviewHighlight })()`, {
    state,
    elements,
    Date,
    matchesFilters: () => true,
    groupKey: () => null,
    byPosition: () => 0,
    setGlobalStatus: (...args: unknown[]) => statusCalls.push(args),
    activateTab: () => {},
  }) as (unit: unknown[]) => void
  navigate([{ id: 'target', position: 0 }])
  assert.equal(elements.search.value, 'target')
  assert.equal(elements.provider.value, 'openai')
  assert.equal(elements.category.value, 'feature')
  assert.equal(elements.changeType.value, 'improved')
  assert.equal(state.day, '2026-11-04')
  assert.equal(state.attentionOnly, true)
  assert.equal(statusCalls.length, 0)
})

test('Update Radar renders full @thsottiaux text and unified official disclosures', () => {
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  const xPostRender = panelSource.slice(panelSource.indexOf('function renderXPost'), panelSource.indexOf('function renderXUpdate'))
  const officialRender = panelSource.slice(panelSource.indexOf('function renderOfficialUpdate'), panelSource.indexOf('function resetTypeLabel'))
  assert.match(xPostRender, /message-time/)
  assert.match(xPostRender, /message-source-label', xProfileLabel\(\)/)
  assert.match(xPostRender, /'source-avatar', \(xProfileUsername\(\)\[0\] \?\? 'X'\)\.toUpperCase\(\)/)
  assert.match(xPostRender, /'貼文'/)
  assert.match(xPostRender, /'續文'/)
  assert.doesNotMatch(xPostRender, /change-label|category-label|attention-chip|appendQuickRead|appendExpandToggle/)
  assert.match(panelFunctionSource('renderOfficialUpdate'), /appendQuickRead\(disclosure\.region, update\)/)
  assert.match(panelFunctionSource('renderOfficialUpdate'), /official-full-text/)
  assert.match(officialRender, /official-record/)
  assert.match(officialRender, /update-card-meta/)
  assert.match(officialRender, /update-time/)
  assert.doesNotMatch(officialRender, /source-avatar|message-bubble|renderXPost/)
  assert.match(panelSource, /new ResizeObserver/)
  assert.match(panelSource, /window\.addEventListener\('resize'/)
  assert.match(officialRender, /buttonText: '展開'/)
  assert.doesNotMatch(panelSource, /appendExpandToggle|previewMeasurements|previewResizeObserver/)
  assert.match(officialRender, /officialHeadline\(update\)/)
  assert.match(styles, /\.message-preview \{[^}]*white-space: pre-wrap/)
  assert.match(styles, /\.update-card-title \{[^}]*-webkit-line-clamp: 2/)
  assert.match(styles, /\.official-preview \{[^}]*-webkit-line-clamp: 1/)
  assert.match(panelSource, /const attentionUnits = units\.filter\(unit => unitNeedsAttention\(unit, now\)\)/)
  assert.match(panelSource, /const attention = attentionUnits\.length/)
  assert.match(styles, /\.official-record \{[^}]*border: 1px solid var\(--radar-border-soft\);[^}]*border-radius: 8px/s)
  assert.doesNotMatch(styles, /\.official-record\.record-(?:openai|anthropic|claude-code)|border-left:\s*4px/)
  assert.match(styles, /\.update-thread \{[^}]*border: 1px solid var\(--radar-border-soft\)[^}]*border-radius: 8px/s)
  assert.match(styles, /\.thread-timeline \{[^}]*border-left: 1px solid var\(--radar-border-soft\)/)
  assert.match(styles, /\.thread-item \+ \.thread-item \{ border-top: 1px solid var\(--radar-border-soft\); \}/)
  assert.match(styles, /@media \(forced-colors: active\)/)
  assert.match(markup, /aria-label="更新摘要"/)
})

test('Update Radar initial skeletons cover no state and an empty all-loading state, then clear busy on data', () => {
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const shouldShowInitialSkeletons = runInNewContext(`(${panelFunctionSource('shouldShowInitialSkeletons')})`) as (radar: unknown) => boolean
  assert.equal(shouldShowInitialSkeletons(null), true)
  assert.equal(shouldShowInitialSkeletons({
    sources: Array.from({ length: 7 }, (_, index) => ({ id: `source-${index}`, status: 'loading' })),
    updates: [],
    codexReset: null,
    baselineSourceIds: [],
    lastCheckedAt: '2026-10-28T08:00:00.000Z',
  }), true)
  assert.equal(shouldShowInitialSkeletons({
    sources: Array.from({ length: 7 }, (_, index) => ({ id: `source-${index}`, status: 'ok' })),
    updates: [{ id: 'openai-1' }],
    codexReset: { latestReset: {} },
    baselineSourceIds: ['openai-api'],
    lastCheckedAt: '2026-10-28T08:01:00.000Z',
  }), false)

  assert.match(panelSource, /tabController\.renderCurrent\(\)/, 'startup renders only the default overview panel')
  assert.doesNotMatch(panelSource, /renderHeatmapSkeleton\(\)\s*renderUpdateListSkeleton\(\)/, 'inactive update content is deferred')
  assert.match(panelFunctionSource('renderSpotlight'), /renderSpotlightSkeleton\(target\)\s*return/)
  assert.match(panelFunctionSource('renderHeatmap'), /renderHeatmapSkeleton\(\)\s*return/)
  assert.match(panelFunctionSource('renderUpdates'), /renderUpdateListSkeleton\(\)\s*return/)
  assert.match(panelFunctionSource('renderSummaryLoading'), /setBusy\(elements\.summaryGrid, show \|\|/)
  assert.match(panelFunctionSource('renderSpotlight'), /setBusy\(target, false\)/)
  assert.match(panelFunctionSource('renderHeatmap'), /setBusy\(elements\.heatmap, officialLoading\)/)
  assert.match(panelFunctionSource('renderUpdates'), /setBusy\(elements\.updates, updateLoading\)/)

  const setBusy = runInNewContext(`(${panelFunctionSource('setBusy')})`) as (element: { setAttribute: (name: string, value: string) => void, removeAttribute: (name: string) => void }, busy: boolean) => void
  const attributes = new Map<string, string>()
  const element = {
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
  }
  setBusy(element, true)
  assert.equal(attributes.get('aria-busy'), 'true')
  setBusy(element, false)
  assert.equal(attributes.has('aria-busy'), false)
})

test('panel refresh and retry trackers wait for loading then completion', () => {
  const createTracker = runInNewContext(`(${panelFunctionSource('createPendingSyncTracker')})`) as (options: Record<string, unknown>) => any
  const tracker = createTracker({ timeoutMs: 30_000, setTimer: () => 1, clearTimer: () => {} })
  tracker.begin('all')
  tracker.observe([{ id: 'openai-api', status: 'ok' }])
  assert.equal(tracker.isPending('all'), true, 'delivery before loading must remain pending')
  tracker.observe([{ id: 'openai-api', status: 'loading' }])
  assert.equal(tracker.isPending('all'), true)
  tracker.observe([{ id: 'openai-api', status: 'ok' }, { id: 'claude-code', status: 'ok' }])
  assert.equal(tracker.isPending('all'), false, 'settle only after loading has been observed')

  tracker.begin('openai-api')
  tracker.observe([{ id: 'openai-api', status: 'loading' }])
  tracker.observe([{ id: 'openai-api', status: 'error' }])
  assert.equal(tracker.isPending('openai-api'), false, 'source retry settles after its loading state ends')

  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  assert.match(panelSource, /dispatchSyncRequest\(syncTracker, message => api\.ui\.postMessage\(message\), 'all'/)
  assert.match(panelSource, /dispatchSyncRequest\([\s\S]*?source\.id,[\s\S]*?radar:retry-source/)
  assert.doesNotMatch(panelSource.slice(panelSource.indexOf("elements.refresh.addEventListener('click'")), /finally\s*\{/)
})

test('panel click request stays pending after delivery and failed delivery releases it immediately', async () => {
  const dispatchSyncRequest = runInNewContext(`(${panelFunctionSource('dispatchSyncRequest')})`) as (...args: any[]) => Promise<boolean>
  let pending = false
  const calls: string[] = []
  const tracker = {
    begin(key: string) { calls.push(`begin:${key}`); pending = true },
    fail(key: string) { calls.push(`fail:${key}`); pending = false },
  }
  let finishDelivery!: (result: { delivered: boolean }) => void
  const deliveredRequest = dispatchSyncRequest(tracker, () => new Promise(resolve => { finishDelivery = resolve }), 'all', { type: 'radar:refresh' })
  assert.equal(pending, true)
  assert.deepEqual(calls, ['begin:all'])
  finishDelivery({ delivered: true })
  assert.equal(await deliveredRequest, true)
  assert.equal(pending, true, 'successful postMessage delivery must await loading and completion states')

  assert.equal(await dispatchSyncRequest(tracker, async () => ({ delivered: false }), 'openai-api', { type: 'radar:retry-source' }), false)
  assert.equal(pending, false, 'failed delivery clears its pending indicator immediately')
  assert.deepEqual(calls.slice(-2), ['begin:openai-api', 'fail:openai-api'])
})

test('panel refresh tracker has a 30 second timeout and delivery failure clears pending immediately', () => {
  const createTracker = runInNewContext(`(${panelFunctionSource('createPendingSyncTracker')})`) as (options: Record<string, unknown>) => any
  const timers: Array<{ callback: () => void, cleared: boolean }> = []
  const tracker = createTracker({
    timeoutMs: 30_000,
    setTimer: (callback: () => void) => {
      const timer = { callback, cleared: false }
      timers.push(timer)
      return timer
    },
    clearTimer: (timer: { cleared: boolean }) => { timer.cleared = true },
  })
  tracker.begin('all')
  assert.equal(tracker.isPending('all'), true)
  timers[0].callback()
  assert.equal(tracker.isPending('all'), false, 'timeout must release pending state')

  tracker.begin('all')
  assert.equal(tracker.isPending('all'), true)
  tracker.fail('all')
  assert.equal(tracker.isPending('all'), false, 'failed delivery must release pending immediately')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  assert.match(panelSource, /timeoutMs:\s*30_000/)
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.match(styles, /\[hidden\]\s*\{[^}]*animation:\s*none/s)
  assert.match(styles, /\[hidden\]\s+\*\s*\{[^}]*animation:\s*none/s)
})

test('worker emits JSON guard-valid source loading state before a refresh fetch completes', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  const releaseFetches = fixture.pauseFetches()
  const startPromise = runtime.start()
  let loadingMessage: Record<string, any> | undefined
  for (let attempt = 0; attempt < 80 && !loadingMessage; attempt += 1) {
    loadingMessage = fixture.panelMessages.find(message => message.type === 'radar:state'
      && Array.isArray((message.state as any)?.sources)
      && (message.state as any).sources.some((source: any) => source.status === 'loading'))
    if (!loadingMessage) await new Promise<void>(resolve => setImmediate(resolve))
  }
  releaseFetches()
  await startPromise

  assert.ok(loadingMessage, 'refresh must post a state containing loading sources')
  assert.deepEqual(fixture.uiMessageRejections, [], 'worker-to-panel UI guard must accept the loading state')
  for (const source of (loadingMessage!.state as any).sources.filter((item: any) => item.status === 'loading')) {
    assert.equal(Object.hasOwn(source, 'error'), false, 'loading entries must omit the non-JSON undefined error field')
  }
  const guard = new PluginUiMessageGuard()
  assert.equal(guard.consume('update-radar', 'worker-to-panel', loadingMessage), null)
  const withUndefinedError = {
    ...loadingMessage,
    state: {
      ...(loadingMessage!.state as any),
      sources: (loadingMessage!.state as any).sources.map((source: any) => source.status === 'loading' ? { ...source, error: undefined } : source),
    },
  }
  assert.equal(new PluginUiMessageGuard().consume('update-radar', 'worker-to-panel', withUndefinedError), 'invalid_request')
  assert.equal(runtime.getState().sources.every(source => source.status !== 'loading'), true)
})

test('Update Radar developer folder passes production archive validation', async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'update-radar-plugin-'))
  try {
    const registry = new PluginRegistry(userData)
    const planned = await registry.planInstallDirectory(pluginRoot)
    assert.equal(planned.ok, true, planned.ok ? '' : planned.error)
  } finally {
    fs.rmSync(userData, { recursive: true, force: true })
  }
})

test('official parsers classify updates and compare Claude Code versions', () => {
  const updates = parseOpenAiChangelog(updatedMarkdown)
  assert.equal(updates.length, 2)
  assert.equal(updates[0].changeType, 'fixed')
  assert.match(updates[0].id, /^openai-[a-f0-9]{16}$/)

  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'claude-code')!
  const compared = withVersionComparisons(parseGithubReleases(definition, githubReleases))
  assert.equal(compared[0].version, 'v2.1.0')
  assert.equal(compared[0].previousVersion, 'v2.0.0')
})

test('several Claude Code releases on the same day are ordered by version and each names the release just before it', () => {
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'claude-code')!
  const release = (version: string, publishedAt: string, lines: string[]) => ({
    tag_name: version,
    published_at: publishedAt,
    html_url: `https://github.com/anthropics/claude-code/releases/tag/${version}`,
    body: lines.map(line => `- ${line}`).join('\n'),
  })
  // 同一天的三版加上前後各一版；每版多條，讓識別碼雜湊的順序和版號順序不同。
  const releases = [
    release('v2.1.352', '2026-12-17T18:35:15Z', ['Added a.', 'Fixed b.']),
    release('v2.1.351', '2026-12-16T23:15:14Z', ['Added c.', 'Fixed d.', 'Improved e.']),
    release('v2.1.350', '2026-12-16T19:45:09Z', ['Fixed f.']),
    release('v2.1.349', '2026-12-16T18:15:07Z', ['Added g.', 'Fixed h.', 'Improved i.', 'Fixed j.']),
    release('v2.1.348', '2026-12-15T20:07:02Z', ['Added k.']),
  ]
  const expected = new Map([
    ['v2.1.352', 'v2.1.351'],
    ['v2.1.351', 'v2.1.350'],
    ['v2.1.350', 'v2.1.349'],
    ['v2.1.349', 'v2.1.348'],
    ['v2.1.348', undefined],
  ])
  for (const input of [releases, [...releases].reverse()]) {
    const compared = withVersionComparisons(parseGithubReleases(definition, JSON.stringify(input)))
    assert.deepEqual([...new Set(compared.map(update => update.version))], [...expected.keys()])
    for (const update of compared) assert.equal(update.previousVersion, expected.get(update.version!), `${update.version} ${update.title}`)
  }

  // 算得出上一版時以目前收錄的版本為準，不沿用存著的值；最舊的一版算不出時，沿用之前算出、確實比它舊的上一版，
  // 比它新的（舊程式依清單順序算錯的）不沿用。
  const stale = parseGithubReleases(definition, JSON.stringify(releases)).map(update => ({ ...update, previousVersion: 'v2.1.300' }))
  const recompared = withVersionComparisons(stale)
  assert.equal(recompared.find(update => update.version === 'v2.1.350')!.previousVersion, 'v2.1.349')
  assert.equal(recompared.find(update => update.version === 'v2.1.348')!.previousVersion, 'v2.1.300')
  const wrongOrder = parseGithubReleases(definition, JSON.stringify(releases)).map(update => ({ ...update, previousVersion: 'v2.1.351' }))
  assert.equal(withVersionComparisons(wrongOrder).find(update => update.version === 'v2.1.348')!.previousVersion, undefined)

  // 同一天較舊的版本較晚才補發（v2.1.350 在 v2.1.351 之後發布）時，仍依版號排序。
  const reissued = [
    release('v2.1.351', '2026-12-16T19:00:00Z', ['Added c.', 'Fixed d.']),
    release('v2.1.350', '2026-12-16T23:30:00Z', ['Fixed f.', 'Added g.']),
    release('v2.1.349', '2026-12-16T18:15:07Z', ['Added h.']),
  ]
  const reissuedOrder = [...new Set(withVersionComparisons(parseGithubReleases(definition, JSON.stringify(reissued))).map(update => update.version))]
  assert.deepEqual(reissuedOrder, ['v2.1.351', 'v2.1.350', 'v2.1.349'])
  // 夾著其他來源同一天的項目時排序仍一致（比較函式維持遞移性）。
  const mixed = [
    ...parseGithubReleases(definition, JSON.stringify(reissued)),
    { id: 'other-a', sourceId: 'anthropic-platform', publishedAt: '2026-12-16', publishedAtTime: '2026-12-16T21:00:00.000Z' },
    { id: 'other-b', sourceId: 'gemini-api', publishedAt: '2026-12-16' },
  ]
  for (const input of [mixed, [...mixed].reverse()]) {
    const order = sortUpdates(input as never[]).map((update: { version?: string }) => update.version).filter(Boolean)
    assert.deepEqual([...new Set(order)], ['v2.1.351', 'v2.1.350', 'v2.1.349'])
  }
})

test('same-day release order follows the local date shown in the panel, not the UTC date', () => {
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'claude-code')!
  const versionsOf = (input: unknown[], timeZone: string) => [...new Set(sortUpdates(input as never[], timeZone).map((update: { version?: string }) => update.version))]
  // 台北同一天（12/17）但跨 UTC 午夜；較舊的 v2.1.350 較晚補發，仍要排在 v2.1.351 之後。
  const taipeiSameDay = parseGithubReleases(definition, JSON.stringify([
    release('v2.1.351', '2026-12-16T23:30:00Z', ['Added a.']),
    release('v2.1.350', '2026-12-17T01:00:00Z', ['Fixed b.']),
  ]))
  assert.deepEqual(versionsOf(taipeiSameDay, 'Asia/Taipei'), ['v2.1.351', 'v2.1.350'])
  // 同一個 UTC 日期，洛杉磯是 12/16 與 12/17 兩天：依面板顯示的日期，12/17 在前。
  const losAngelesTwoDays = parseGithubReleases(definition, JSON.stringify([
    release('v2.1.352', '2026-12-17T02:00:00Z', ['Added c.']),
    release('v2.1.351', '2026-12-17T20:00:00Z', ['Fixed d.']),
  ]))
  assert.deepEqual(versionsOf(losAngelesTwoDays, 'America/Los_Angeles'), ['v2.1.351', 'v2.1.352'])
  // 在 UTC 是同一天，依版號排序。
  assert.deepEqual(versionsOf(losAngelesTwoDays, 'UTC'), ['v2.1.352', 'v2.1.351'])
})

test('sorting a thousand releases does not create a date formatter per comparison', () => {
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'claude-code')!
  const releases = Array.from({ length: 50 }, (_, index) => release(`v3.0.${index}`, `2026-12-${String(1 + (index % 20)).padStart(2, '0')}T${String(index % 24).padStart(2, '0')}:00:00Z`, Array.from({ length: 20 }, (__, line) => `Fixed item ${index}-${line}.`)))
  // parseGithubReleases 一次最多收 10 版，所以一版一版解析。
  const updates = releases.flatMap(item => parseGithubReleases(definition, JSON.stringify([item])))
  const original = Intl.DateTimeFormat
  let created = 0
  Intl.DateTimeFormat = new Proxy(original, { construct(target, args) { created += 1; return Reflect.construct(target, args) }, apply(target, self, args) { created += 1; return Reflect.apply(target, self, args) } })
  try {
    sortUpdates(updates, 'Asia/Taipei')
    sortUpdates(updates, 'America/Los_Angeles')
  } finally {
    Intl.DateTimeFormat = original
  }
  assert.ok(updates.length >= 1000, `${updates.length} updates`)
  assert.ok(created <= 2, `created ${created} formatters`)
})

test('the oldest Claude Code release left after the message budget keeps its previous version on retry, 304 and restart', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  // 每版多條長說明，放不進訊息預算時整版捨棄最舊的版本。
  const long = (version: string, index: number) => `Fixed ${version} item ${index} ${'x'.repeat(1400)}.`
  const versions = ['v1.0.9', 'v1.0.8', 'v1.0.7', 'v1.0.6', 'v1.0.5', 'v1.0.4']
  fixture.setGithubBody(JSON.stringify(versions.map((version, offset) => release(version, `2026-10-${28 - offset}T04:00:00Z`, Array.from({ length: 60 }, (_, index) => long(version, index))))))
  await runtime.start()
  const kept = (runtime.getState().updates as Array<{ sourceId: string, version?: string, previousVersion?: string }>).filter(update => update.sourceId === 'claude-code')
  const keptVersions = [...new Set(kept.map(update => update.version))]
  assert.ok(keptVersions.length > 1 && keptVersions.length < versions.length, `budget dropped some versions: ${keptVersions.join(' ')}`)
  const oldest = keptVersions.at(-1)!
  const expectedPrevious = versions[versions.indexOf(oldest) + 1]
  assert.ok(kept.filter(update => update.version === oldest).every(update => update.previousVersion === expectedPrevious))

  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'gemini-cli' })
  const after = (runtime.getState().updates as Array<{ sourceId: string, version?: string, previousVersion?: string }>).filter(update => update.sourceId === 'claude-code' && update.version === oldest)
  assert.ok(after.length > 0)
  assert.ok(after.every(update => update.previousVersion === expectedPrevious), `${oldest} still shows ${expectedPrevious}`)

  // 上游回 304：沿用快取，以裁切過的清單重算時不能把上一版算掉。
  const claudeUrl = SOURCE_DEFINITIONS.find(definition => definition.id === 'claude-code')!.url
  fixture.setResponse(claudeUrl, { status: 304 })
  const previousOf = (target: { getState(): { updates: unknown[] } }) => [...new Set((target.getState().updates as Array<{ sourceId: string, version?: string, previousVersion?: string }>)
    .filter(update => update.sourceId === 'claude-code' && update.version === oldest).map(update => update.previousVersion))]
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'claude-code' })
  assert.ok(fixture.fetchCalls.filter(call => call.url === claudeUrl).length >= 2, 'Claude Code was requested again')
  assert.deepEqual(previousOf(runtime), [expectedPrevious], 'after 304')

  // 重啟：從精簡格式存檔讀回後重算，上一版仍在；重啟後再回 304 也一樣。
  const restarted = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await restarted.start()
  assert.deepEqual(previousOf(restarted), [expectedPrevious], 'after restart')
  await fixture.getPanelHandler()?.({ type: 'radar:refresh' })
  assert.deepEqual(previousOf(restarted), [expectedPrevious], 'after restart and 304')
})

test('OpenAI changelog parser reads h4 day headings under a Full changelog section with the same ids', () => {
  const nestedMarkdown = `# Changelog

## What's new

### Share live video in a voice session

Set \`session.model\` to \`gpt-live-1.2\`.

## Full changelog

Upcoming deprecations are listed on the deprecations page.

### October, 2026

#### Oct 27

Fix · Model: gpt-example

Fixed image input handling for \`gpt-example\`.

#### Oct 20

Feature · API: v1/responses

You can now choose 12-hour prompt caching in the API.

### Not a date

This trailing note is not part of any day.
`
  const nested = parseOpenAiChangelog(nestedMarkdown)
  assert.deepEqual(nested.map(update => update.publishedAt), ['2026-10-27', '2026-10-20'])
  assert.deepEqual(nested.map(update => update.id), parseOpenAiChangelog(updatedMarkdown).map(update => update.id))
  assert.equal(nested.some(update => /live video|trailing note/.test(`${update.title} ${update.summary}`)), false)
})

function release(tag: string, publishedAt: string, bullets: string[]) {
  return {
    tag_name: tag,
    published_at: publishedAt,
    html_url: `https://github.com/anthropics/claude-code/releases/tag/${tag}`,
    body: bullets.map(bullet => `- ${bullet}`).join('\n'),
  }
}

test('Claude Code parser keeps whole releases in order and drops a summary that repeats the title', () => {
  const definition = { ...SOURCE_DEFINITIONS.find(source => source.id === 'claude-code')!, maxItems: 4 }
  const updates = parseGithubReleases(definition, JSON.stringify([
    release('v2.2.0', '2026-10-28T04:00:00Z', ['Fixed one.', 'Added two.', 'Improved three.']),
    release('v2.1.9', '2026-10-27T04:00:00Z', ['Fixed four.', 'Fixed five.']),
  ]))
  // 第二版放不下時整版捨棄，版本卡的分類數量才不會少算。
  assert.deepEqual(updates.map(update => [update.version, update.position]), [['v2.2.0', 0], ['v2.2.0', 1], ['v2.2.0', 2]])
  assert.equal(updates[0].summary, '')
  assert.equal(updates[0].title, 'Fixed one.')

  const oversized = parseGithubReleases(definition, JSON.stringify([
    release('v3.0.0', '2026-10-28T04:00:00Z', ['Added a.', 'Added b.', 'Added c.', 'Added d.', 'Added e.']),
  ]))
  assert.equal(oversized.length, 4, 'the newest release is truncated rather than dropped')
  // Claude Code 以版本數計：讀最近 10 版，條目上限只防單一版本異常地長；放不進面板訊息時由 worker 整版捨棄舊版本。
  assert.equal(SOURCE_DEFINITIONS.find(source => source.id === 'claude-code')!.maxItems, 1000)
  assert.equal((SOURCE_DEFINITIONS.find(source => source.id === 'claude-code') as { trimByRelease?: boolean }).trimByRelease, true)
})

test('changelog bullets are classified by their leading verb before body keywords', () => {
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'claude-code')!
  const updates = parseGithubReleases(definition, JSON.stringify([release('v2.2.0', '2026-10-28T04:00:00Z', [
    'Fixed logout reporting success when the sign-in was not removed',
    '[VSCode] Fixed a startup warning for a deprecated key',
    'Changed the Bash tool to clear inherited aliases',
    'Removed the legacy --foo flag',
    'Added a new setting',
  ])]))
  assert.deepEqual(updates.map(update => update.changeType), ['fixed', 'fixed', 'improved', 'removed', 'added'])
})

test('a scope prefix such as "Remote Control:" does not hide the leading verb, and Released counts as added', () => {
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'claude-code')!
  const updates = parseGithubReleases(definition, JSON.stringify([release('v2.2.0', '2026-10-28T04:00:00Z', [
    "Remote Control: Fixed a failed start deleting a returning session's worktree. If that hook fails, back up and remove the folder",
    'Self-hosted runner: Changed the default Opus and Sonnet',
    // 開頭本來就是動詞時照原本判斷，不去掉冒號前的字。
    'Changed forceLoginOrgUUID: with forceRemoteSettingsRefresh, some sessions now stop',
    'Fixed for mods: messages that a compaction hook removed came back on resume',
    'Released OpenAI Java SDK 5.0 with improved extensibility and removal of retired APIs',
    'Windows: Removed the legacy installer shortcut',
  ])]))
  assert.deepEqual(updates.map(update => update.changeType), ['fixed', 'improved', 'improved', 'fixed', 'added', 'removed'])
})

test('GitHub releases keep the UTC date for their ids and add the publish time so dates show in local time', async () => {
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'claude-code')!
  // 23:15 UTC 在台灣是隔天早上；識別碼仍用 UTC 日期，同一 UTC 日的不同時間識別碼相同。
  type Dated = { id: string, version?: string, publishedAt?: string, publishedAtTime?: string }
  const late = parseGithubReleases(definition, JSON.stringify([release('v2.2.0', '2026-12-16T23:15:14Z', ['Added a.'])]))[0] as Dated
  const early = parseGithubReleases(definition, JSON.stringify([release('v2.2.0', '2026-12-16T01:00:00Z', ['Added a.'])]))[0] as Dated
  assert.equal(late.publishedAt, '2026-12-16')
  assert.equal(late.publishedAtTime, '2026-12-16T23:15:14.000Z')
  assert.equal(late.id, early.id)

  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  fixture.setGithubBody(JSON.stringify([release('v2.2.0', '2026-12-16T23:15:14Z', ['Added a.']), ...JSON.parse(githubReleases)]))
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'claude-code' })
  const localDay = localDateKey('2026-12-16T23:15:14Z', Intl.DateTimeFormat().resolvedOptions().timeZone)
  assert.equal(fixture.notifications[0]?.body, `${localDay} · 新增 1`)
  const stateUpdates = runtime.getState().updates as Dated[]
  assert.ok(stateUpdates.filter(update => update.version === 'v2.2.0').every(update => update.publishedAtTime === '2026-12-16T23:15:14.000Z'))
  // 存檔與面板訊息的精簡格式保留發布時間。
  const reloaded = unpackUpdates(packUpdates(stateUpdates)) as Dated[]
  assert.equal(reloaded.find(update => update.version === 'v2.2.0')?.publishedAtTime, '2026-12-16T23:15:14.000Z')
})

test('Claude Code notifications are grouped per new version and absorb backfilled known versions', () => {
  assert.ok(compareVersions('v2.1.314', 'v2.1.99') > 0)
  assert.equal(compareVersions('v2.1.0', '2.1.0'), 0)
  const change = (version: string, id: string) => ({ id, sourceId: 'claude-code', version, changeType: 'fixed' })
  const known = [change('v2.1.312', 'a')]
  const entries = notificationEntries([
    change('v2.1.314', 'b'), change('v2.1.314', 'c'),
    change('v2.1.312', 'd'),
    change('v2.1.311', 'e'),
    { id: 'openai-x', sourceId: 'openai-api', changeType: 'added' },
  ], known)
  assert.deepEqual(entries.map((entry: any) => entry.kind === 'release' ? `${entry.version}:${entry.updates.length}` : entry.update.id), ['v2.1.314:2', 'openai-x'])

  const withoutHistory = notificationEntries([change('v2.1.314', 'b'), change('v2.1.311', 'e')], [])
  assert.deepEqual(withoutHistory.map((entry: any) => entry.version), ['v2.1.314'])
})

test('a new Claude Code version sends one notification with per-type counts', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  assert.equal(fixture.notifications.length, 0)
  fixture.setGithubBody(JSON.stringify([
    release('v2.2.0', '2026-10-28T04:00:00Z', ['Added a.', 'Fixed b.', 'Fixed c.', 'Removed d.', 'Fixed e.']),
    ...JSON.parse(githubReleases),
  ]))
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'claude-code' })
  assert.equal(fixture.notifications.length, 1)
  assert.equal(fixture.notifications[0]?.title, 'Claude Code v2.2.0 已發布')
  // 通知以本地日期顯示發布時間（第 11 項起）；04:00 UTC 在 UTC−4 以西是前一天，所以用同一時刻換算。
  const localDay = localDateKey('2026-10-28T04:00:00Z', Intl.DateTimeFormat().resolvedOptions().timeZone)
  assert.equal(fixture.notifications[0]?.body, `${localDay} · 新增 1 · 修正 3 · 移除 1`)
  assert.equal(fixture.notifications[0]?.priority, 'normal')
  assert.equal(fixture.notifications[0]?.dedupeKey, 'update-radar-claude-code-v2.2.0')
  assert.ok(runtime.getState().updates.filter(update => update.version === 'v2.2.0').every(update => Number.isInteger(update.position)))
})

test('state that would exceed the panel message limit drops the oldest updates first', () => {
  // 解析結果的標題一定是字串，精簡格式不收沒有標題的項目。
  const update = (index: number) => ({ id: `u${index}`, sourceId: 'openai-api', title: `t${index}`, summary: 'x'.repeat(2000) })
  const state = {
    sources: [{ id: 'openai-api', itemCount: 200 }, { id: 'codex-resets', itemCount: 1 }],
    updates: Array.from({ length: 200 }, (_, index) => update(index)),
  }
  const fitted = fitStateToMessageBudget(state)
  assert.ok(fitted.updates.length < 200 && fitted.updates.length > 50)
  assert.equal(fitted.updates[0].id, 'u0')
  assert.ok(new TextEncoder().encode(JSON.stringify({ type: 'radar:state', state: storedStateFor(fitted) })).byteLength <= 230 * 1024)
  assert.equal(fitted.sources[0].itemCount, fitted.updates.length)
  assert.equal(fitted.sources[1].itemCount, 1)
  const small = { ...state, updates: state.updates.slice(0, 3) }
  assert.equal(fitStateToMessageBudget(small), small)
})

test('panel groups a Claude Code version and a multi-item Platform day into one card each', () => {
  const source = ['updateDate', 'isXPost', 'attentionSignal', 'findThreadRootId', 'groupKey', 'byPosition', 'groupUpdates', 'updateUnits', 'isCriticalChange', 'unitNeedsAttention']
    .map(panelFunctionSource).join('\n')
  const panel = runInNewContext(`(() => { const ATTENTION_WINDOW_DAYS = 14; ${source}
return { groupUpdates, updateUnits, unitNeedsAttention } })()`) as any
  const change = (id: string, sourceId: string, extra: Record<string, unknown>) => ({ id, sourceId, provider: 'anthropic', changeType: 'fixed', title: id, summary: '', ...extra })
  const updates = [
    change('b', 'claude-code', { version: 'v2', position: 1 }),
    change('p2', 'anthropic-platform', { publishedAt: '2026-10-29', position: 1 }),
    change('o', 'openai-api', { changeType: 'added' }),
    change('a', 'claude-code', { version: 'v2', position: 0, changeType: 'removed', publishedAtTime: '2026-10-28T07:00:00.000Z' }),
    change('p1', 'anthropic-platform', { publishedAt: '2026-10-29', position: 0 }),
    change('p3', 'anthropic-platform', { publishedAt: '2026-10-28', position: 0 }),
    change('c', 'claude-code', { version: 'v1', position: 0 }),
  ]
  const groups = panel.groupUpdates(updates)
  assert.equal(JSON.stringify(groups.map((group: any) => [group.kind, group.updates.map((update: any) => update.id).join('')])),
    JSON.stringify([['changes', 'ab'], ['changes', 'p1p2'], ['single', 'o'], ['single', 'p3'], ['changes', 'c']]))
  const units = panel.updateUnits(updates)
  assert.equal(units.length, 5)
  assert.equal(JSON.stringify(units.map((unit: unknown) => panel.unitNeedsAttention(unit, FIXED_NOW))), '[true,false,false,false,false]')
})

test('Update Radar needs attention only within the 14-day publication or lifecycle window', () => {
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  assert.match(panelSource, /const ATTENTION_WINDOW_DAYS = 14\s*\/\/[^\n]+/)
  const source = [
    'updateDate', 'isXPost', 'groupKey', 'isCriticalChange', 'attentionSignal', 'unitNeedsAttention',
  ].map(panelFunctionSource).join('\n')
  const unitNeedsAttention = runInNewContext(`(() => { const ATTENTION_WINDOW_DAYS = 14; ${source}\nreturn unitNeedsAttention })()`, { Date }) as (unit: unknown[], now: number) => boolean
  const now = Date.parse('2026-11-04T12:00:00.000Z')
  const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString()
  const attentionUnit = (extra: Record<string, unknown> = {}) => [{
    id: 'deprecated-api',
    provider: 'openai',
    sourceId: 'openai-api',
    changeType: 'deprecated',
    publishedAtTime: daysAgo(3),
    ...extra,
  }]

  assert.equal(unitNeedsAttention(attentionUnit({ publishedAtTime: daysAgo(15) }), now), false, 'a 15-day-old deprecation has expired')
  assert.equal(unitNeedsAttention(attentionUnit({ publishedAtTime: daysAgo(3) }), now), true, 'a 3-day-old deprecation remains current')
  assert.equal(unitNeedsAttention(attentionUnit({ publishedAtTime: daysAgo(30), retirements: [{ date: '2026-11-14' }] }), now), true, 'a retirement in 10 days remains current')
  assert.equal(unitNeedsAttention(attentionUnit({ publishedAtTime: daysAgo(30), retirements: [{ date: '2026-10-15' }] }), now), false, 'a retirement date 20 days past does not extend attention')
  assert.equal(unitNeedsAttention(attentionUnit({ publishedAtTime: daysAgo(30), effectiveAt: '2026-11-04' }), now), true, 'an effective date today is included')
  assert.equal(unitNeedsAttention(attentionUnit({ provider: 'x', sourceId: 'x-thsottiaux', publishedAtTime: daysAgo(1), effectiveAt: '2026-11-05' }), now), false, '@thsottiaux posts never need attention')
  const invalidDateNow = Date.parse('2026-11-20T12:00:00.000Z')
  assert.equal(unitNeedsAttention(attentionUnit({ publishedAtTime: '2026-11-31', effectiveAt: '2026-11-31', retirements: [{ date: '2026-11-31' }] }), invalidDateNow), false, 'unparseable and normalized-invalid dates do not satisfy the time window')
})

test('grouped cards route large change sets to details and return focus to the details action', () => {
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.match(panelSource, /const CHANGE_INLINE_EXPAND_MAX = 20/)
  assert.match(panelFunctionSource('renderChangeGroup'), /matches\.length > CHANGE_INLINE_EXPAND_MAX/)
  assert.doesNotMatch(panelSource, /CHANGE_PREVIEW|previewChanges|change-preview/)
  assert.match(panelFunctionSource('renderChangeGroup'), /appendText\(actions, 'button', 'change-detail-open', `查看全部 \$\{matches\.length\} 項變更`\)/)
  assert.match(panelFunctionSource('renderChangeGroup'), /article\.append\(actions\)[\s\S]*return article/)
  assert.doesNotMatch(panelFunctionSource('renderChangeGroup').slice(0, panelFunctionSource('renderChangeGroup').indexOf('const disclosure')), /createDisclosure/)
  assert.match(panelFunctionSource('renderChangeGroup'), /appendChangeBrowser\(disclosure\.region, matches\)/)
  assert.match(panelSource, /button\.setAttribute\('aria-pressed', String\(button\.dataset\.type === selected\)\)/)
  assert.match(panelSource, /event\.key === 'Escape' && state\.detail/)
  assert.match(panelSource, /window\.scrollTo\(0, detail\.scrollY\)/)
  assert.match(panelFunctionSource('closeChangeDetail'), /const returnTarget = elements\.updates\.querySelector\(`\[data-detail-key="\$\{CSS\.escape\(detail\.key\)\}"\]`\)[\s\S]*returnTarget\?\.focus\(\{ preventScroll: true \}\)/)
  assert.match(markup, /id="change-detail" class="change-detail" hidden/)
  assert.match(markup, /id="change-detail-back"[^>]*type="button"/)
  assert.match(styles, /\.change-group-actions \{[^}]*flex-wrap: wrap/)
  assert.doesNotMatch(styles, /\.change-group-actions \.card-disclosure-button/)
  assert.match(styles, /\.change-group-actions \.change-detail-open \{[^}]*min-height: 36px[^}]*border-radius: var\(--radar-radius-pill\)/)

  class PanelMockElement {
    id = ''
    tagName = ''
    type = ''
    className = ''
    hidden = false
    dateTime = ''
    focused = false
    parent: PanelMockElement | null = null
    children: PanelMockElement[] = []
    attributes = new Map<string, string>()
    listeners = new Map<string, (...args: any[]) => void>()
    dataset: Record<string, string> = {}
    private ownText = ''
    get textContent() { return this.ownText + this.children.map(child => child.textContent).join('') }
    set textContent(value: string) { this.replaceChildren(); this.ownText = String(value ?? '') }
    append(...children: PanelMockElement[]) {
      this.ownText = ''
      for (const child of children) {
        const oldIndex = child.parent?.children.indexOf(child) ?? -1
        if (oldIndex >= 0) child.parent!.children.splice(oldIndex, 1)
        child.parent = this
        this.children.push(child)
      }
    }
    replaceChildren(...children: PanelMockElement[]) {
      for (const child of this.children) child.parent = null
      this.children = []
      this.ownText = ''
      this.append(...children)
    }
    setAttribute(name: string, value: string) { this.attributes.set(name, value) }
    getAttribute(name: string) { return this.attributes.get(name) ?? null }
    addEventListener(name: string, listener: (...args: any[]) => void) { this.listeners.set(name, listener) }
    focus() { this.focused = true }
    scrollIntoView(options: unknown) { (this as any).scrollOptions = options }
    querySelector(selector: string): PanelMockElement | null { return this.querySelectorAll(selector)[0] ?? null }
    querySelectorAll(selector: string): PanelMockElement[] {
      const attributeMatch = /^\[data-detail-key="([^"]+)"\]$/.exec(selector)
      const matches: PanelMockElement[] = []
      const queue = [...this.children]
      while (queue.length) {
        const node = queue.shift()!
        if (selector === '[role="region"]' && node.getAttribute('role') === 'region') matches.push(node)
        else if (selector === 'button[aria-expanded]' && node.tagName === 'BUTTON' && node.getAttribute('aria-expanded') !== null) matches.push(node)
        else if (selector === 'button' && node.tagName === 'BUTTON') matches.push(node)
        else if (selector.startsWith('.') && node.className.split(/\s+/u).includes(selector.slice(1))) matches.push(node)
        else if (attributeMatch && node.dataset.detailKey === attributeMatch[1]) matches.push(node)
        queue.push(...node.children)
      }
      return matches
    }
  }

  const context: Record<string, any> = {
    document: {
      createElement: (tagName: string) => Object.assign(new PanelMockElement(), { tagName: tagName.toUpperCase() }),
      createElementNS: (_namespace: string, tagName: string) => Object.assign(new PanelMockElement(), { tagName: tagName.toUpperCase() }),
    },
    state: { expanded: new Set<string>(['release:v2.1.316']), disclosures: new Map<string, boolean>(), activeTab: 'updates', detail: null },
    labels: { changeType: { added: '新增', improved: '改善', fixed: '修正', deprecated: '棄用', removed: '移除' } },
    CHANGE_INLINE_EXPAND_MAX: 20,
    CHANGE_SECTION_ORDER: ['added', 'improved', 'fixed', 'deprecated', 'removed'],
    byPosition: (a: any, b: any) => a.position - b.position,
    sourceLabel: () => 'Claude Code',
    unitNeedsAttention: () => false,
    formatUpdateTime: () => '現在',
    updateTimestamp: (update: any) => update.position,
    groupKey: (update: any) => `release:${update.version}`,
    changeGroupTitle: (update: any) => update.version,
    appendText: (parent: PanelMockElement, tagName: string, className: string, text: string) => {
      const node = new PanelMockElement()
      node.tagName = tagName.toUpperCase()
      node.className = className
      node.textContent = text
      parent.append(node)
      return node
    },
    createIcon: () => new PanelMockElement(),
    appendGroupedChange: (parent: PanelMockElement, update: any) => {
      const item = new PanelMockElement()
      item.tagName = 'LI'
      item.className = 'change-item'
      item.textContent = update.id
      parent.append(item)
    },
    appendSourceAction: (parent: PanelMockElement) => {
      const source = new PanelMockElement()
      source.className = 'source-button'
      source.textContent = '查看官方來源'
      parent.append(source)
    },
    openChangeDetail: (key: string) => { context.openedDetailKey = key },
  }
  context.appendChangeSections = runInNewContext(`(${panelFunctionSource('appendChangeSections')})`, context)
  context.appendChangeBrowser = runInNewContext(`(${panelFunctionSource('appendChangeBrowser')})`, context)
  context.createDisclosure = runInNewContext(`(${panelFunctionSource('createDisclosure')})`, context)
  const renderChangeGroup = runInNewContext(`(${panelFunctionSource('renderChangeGroup')})`, context) as
    (changes: any[], matches: any[], unitKey: string) => PanelMockElement
  const largeChanges = Array.from({ length: 21 }, (_, position) => ({
    id: `change-${position}`, sourceId: 'claude-code', version: 'v2.1.316', previousVersion: 'v2.1.315',
    changeType: 'added', position, publishedAt: '2026-11-04',
  }))
  const largeCard = renderChangeGroup(largeChanges, largeChanges, 'release:v2.1.316')
  const largeDetailButton = largeCard.querySelector('.change-detail-open')
  assert.equal(largeCard.querySelectorAll('button[aria-expanded]').length, 0, 'large cards have no disclosure button')
  assert.equal(largeCard.querySelectorAll('[role="region"]').length, 0, 'large cards have no disclosure region')
  assert.equal(largeCard.querySelectorAll('button').length, 1, 'the large card has only its details button')
  assert.equal(largeCard.querySelectorAll('.change-detail-open').length, 1, 'the card has exactly one details action')
  assert.equal(largeDetailButton?.textContent, '查看全部 21 項變更')
  assert.equal(largeCard.querySelectorAll('.change-preview').length, 0, 'large cards have no inline preview')
  assert.equal(largeCard.querySelectorAll('.source-button').length, 0, 'the source action remains on the details page')
  assert.ok(largeCard.children.indexOf(largeCard.querySelector('.change-counts')!) < largeCard.children.indexOf(largeDetailButton!.parent!), 'the details action follows the type counts')
  assert.equal(context.state.expanded.has('release:v2.1.316'), true, 'a stale expanded key is harmless and remains untouched')
  largeDetailButton?.listeners.get('click')?.()
  assert.equal(context.openedDetailKey, 'release:v2.1.316', 'the details action opens its matching detail page')

  const smallCard = renderChangeGroup(largeChanges.slice(0, 20), largeChanges.slice(0, 20), 'release:v2.1.315')
  const smallDisclosureButton = smallCard.querySelector('button[aria-expanded]')
  const smallRegion = smallCard.querySelector('[role="region"]')
  assert.equal(smallCard.querySelectorAll('button[aria-expanded]').length, 1, 'cards with 20 or fewer changes retain one disclosure button')
  assert.equal(smallDisclosureButton?.getAttribute('aria-expanded'), 'false', 'the small card starts collapsed')
  assert.equal(smallRegion?.hidden, true)
  assert.equal(smallCard.querySelectorAll('.change-detail-open').length, 0, 'cards with 20 or fewer changes have no details action')
  smallDisclosureButton?.listeners.get('click')?.()
  assert.equal(smallDisclosureButton?.getAttribute('aria-expanded'), 'true')
  assert.equal(smallRegion?.hidden, false)
  assert.equal(smallCard.querySelectorAll('.change-item').length, 20, 'expanding a small card shows the complete grouped list')

  const updates = new PanelMockElement()
  updates.append(largeCard)
  const detailView = new PanelMockElement()
  const tabList = new PanelMockElement()
  context.elements = {
    detailView,
    tabList,
    panels: { overview: new PanelMockElement(), updates: new PanelMockElement(), reset: new PanelMockElement() },
    updates,
  }
  context.tabController = { renderIfStale() {} }
  context.syncTabLifecycles = () => {}
  context.updateStickyMeasurements = () => {}
  context.CSS = { escape: (value: string) => value }
  context.window = { scrollTo() {} }
  context.state.detail = { key: 'release:v2.1.316', scrollY: 120 }
  const closeChangeDetail = runInNewContext(`(${panelFunctionSource('closeChangeDetail')})`, context) as () => void
  closeChangeDetail()
  assert.equal(largeDetailButton?.focused, true, 'return from the details page restores focus to the moved action button')
  assert.equal((largeDetailButton as any)?.scrollOptions?.block, 'nearest')
})

test('Update Radar uses its own palette in both themes and keeps hex colors in tokens only', () => {
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.doesNotMatch(styles, /var\(--organic-(?!font|space|radius)[a-z-]+/, 'colors must not come from the pet theme')
  assert.doesNotMatch(styles, /var\(--(?:surface|text|accent|state|border)-[a-z-]+/, 'colors must not come from the host dark theme')
  const dark = styles.match(/:root\[data-theme="dark"\] \{([^}]*)\}/)?.[1] ?? ''
  const systemDark = styles.match(/@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme="light"\]\) \{([^}]*)\}/)?.[1] ?? ''
  const tokens = (block: string) => JSON.stringify(Array.from(block.matchAll(/(--[\w-]+):\s*([^;]+);/g), ([, name, value]) => [name, value.trim()]))
  assert.equal(tokens(dark), tokens(systemDark), 'manual dark and system dark use identical tokens')
  for (const token of ['--radar-bg', '--radar-surface', '--radar-text', '--radar-accent', '--provider-claude-code', '--provider-x', '--heat-level-4']) {
    assert.match(dark, new RegExp(`${token}:`), `dark theme defines ${token}`)
  }
  const outsideTokens = styles.split('\n').filter(line => /#[0-9a-f]{3,8}\b/i.test(line) && !/^\s*--[a-z0-9-]+:/.test(line))
  assert.deepEqual(outsideTokens, [])
})

test('Update Radar visual polish uses accessible SVG icons and preserves reset copy', () => {
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  const iconHelper = panelFunctionSource('createIcon')
  assert.match(iconHelper, /document\.createElementNS\(SVG_NS, 'svg'\)/)
  assert.match(iconHelper, /document\.createElementNS\(SVG_NS, 'path'\)/)
  assert.match(iconHelper, /svg\.setAttribute\('aria-hidden', 'true'\)/)
  assert.match(iconHelper, /svg\.setAttribute\('focusable', 'false'\)/)
  assert.match(iconHelper, /path\.setAttribute\('d', pathData\)/)
  assert.doesNotMatch(iconHelper, /document\.createElement\(|innerHTML|insertAdjacentHTML|\beval\s*\(/)
  assert.match(panelSource, /const ICON_PATHS = Object\.freeze\(/)
  const iconPaths = panelSource.match(/const ICON_PATHS = Object\.freeze\(\{([\s\S]*?)\n\}\)/)?.[1] ?? ''
  for (const [, name] of iconPaths.matchAll(/^\s{2}([a-z][a-z-]*):/gm)) {
    if (name === 'external' || name === 'x') continue // These paths are selected together for update links.
    assert.match(panelSource, new RegExp(`createIcon\\('${name}'`), `ICON_PATHS entry ${name} is used`)
  }
  assert.match(panelSource, /createIcon\(isXPost\(update\) \? 'x' : 'external'\)/)
  assert.doesNotMatch(markup, /class="(?:eyebrow|intro)"|AI 公開更新/)
  assert.match(markup, /<header class="radar-header">/)
  assert.match(styles, /\.radar-header \{[^}]*height: 48px;[^}]*max-height: 48px/)
  assert.match(styles, /h1 \{[^}]*font-size: 16px;[^}]*font-weight: 600/)
  assert.match(markup, /<button id="refresh"[^>]*>[\s\S]*?<svg class="refresh-icon"[^>]*aria-hidden="true"[\s\S]*?<span>重新整理<\/span>/)
  assert.match(markup, /id="time-mode-label">相對時間<\/span>/)
  assert.match(panelSource, /elements\.timeModeLabel\.textContent = state\.absoluteTime \? '絕對時間' : '相對時間'/)
  assert.match(markup, /class="summary-card summary-info"/)
  assert.match(markup, /class="summary-card summary-attention"/)
  assert.match(markup, /class="summary-card summary-healthy"/)
  assert.match(styles, /\.summary-info \{ --summary-tone: var\(--radar-accent\); \}/)
  assert.match(styles, /\.summary-attention \{ --summary-tone: var\(--radar-warning\); \}/)
  assert.match(styles, /\.summary-healthy \{ --summary-tone: var\(--radar-success\); \}/)
  assert.doesNotMatch(markup, /summary-icon/)
  assert.doesNotMatch(styles, /\.summary-card[^}]*background:\s*color-mix|\.summary-icon/)
  assert.match(panelSource, /appendHighlightedNumbers\(countdown, countdownText\)/)
  assert.match(panelSource, /appendHighlightedNumbers\(countdown, formatTimeSinceReset\(reset\.stats\.lastResetAt\)\)/)
  assert.match(panelSource, /countdown\.setAttribute\('aria-label', `距預定重設時間 \$\{countdown\.textContent\}`\)/)
  const iconTags = markup.match(/<svg\b[^>]*>/g) ?? []
  assert.ok(iconTags.length >= 4, 'functional theme, refresh, and search icons remain')
  for (const iconTag of iconTags) {
    assert.match(iconTag, /aria-hidden="true"/)
    assert.match(iconTag, /focusable="false"/)
  }

  const appendHighlightedNumbers = runInNewContext(`(${panelFunctionSource('appendHighlightedNumbers')})`, {
    document: {
      createTextNode: (text: string) => ({ textContent: text, children: [] }),
      createElement: (tagName: string) => ({
        tagName, className: '', children: [], ownText: '',
        set textContent(value: string) { this.ownText = value },
        get textContent() { return this.ownText + this.children.map((node: any) => node.textContent).join('') },
        append(...nodes: any[]) { this.children.push(...nodes) },
      }),
    },
  }) as (parent: { append: (...nodes: Array<{ textContent: string, className?: string }>) => void }, value: string) => void
  const appended: Array<{ textContent: string, className?: string, children?: Array<{ textContent: string, className?: string }> }> = []
  const originalCopy = '距上次重設 27 小時'
  appendHighlightedNumbers({ append: (...nodes) => appended.push(...nodes) }, originalCopy)
  assert.equal(appended.map(node => node.textContent).join(''), originalCopy)
  assert.deepEqual(appended.flatMap(node => node.children ?? []).filter(node => node.className === 'codex-reset-number').map(node => node.textContent), ['27'])
  assert.deepEqual(appended.filter(node => node.className === 'codex-reset-value-group').map(node => node.textContent), ['27 小時'])
  assert.match(styles, /\.codex-reset-value-group \{ white-space: nowrap; \}/)
})

test('Update Radar Phase 5 applies the compact type, color, and surface rules', () => {
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.doesNotMatch(styles, /box-shadow|gradient\s*\(|backdrop-filter/i)
  assert.doesNotMatch(markup + styles, /eyebrow|class="intro"/)
  for (const [, rawSize] of styles.matchAll(/font-size\s*:\s*([^;]+);/g)) {
    const size = rawSize.trim().replace(/\s*!important$/, '')
    assert.ok(/^\d+(?:\.\d+)?px$/.test(size)
      ? ['12px', '13px', '14px', '16px', '24px'].includes(size)
      : /^var\(--radar-font-(?:small|body|heading)\)$/.test(size), `unsupported font size: ${rawSize}`)
  }
  for (const [, rawWeight] of styles.matchAll(/font-weight\s*:\s*([^;]+);/g)) {
    const weight = rawWeight.trim().replace(/\s*!important$/, '')
    assert.ok(['400', '500', '600'].includes(weight), `unsupported font weight: ${rawWeight}`)
  }
  assert.match(styles, /--radar-gap-1:\s*4px;[\s\S]*--radar-gap-2:\s*8px;[\s\S]*--radar-gap-3:\s*12px;[\s\S]*--radar-gap-4:\s*16px;/)
  assert.match(styles, /--radar-border-soft:\s*rgba\(/)
  assert.match(styles, /font-variant-numeric:\s*tabular-nums/)
  assert.match(styles, /\.radar-header \{[^}]*height: 48px;[^}]*max-height: 48px/)
  assert.match(styles, /h1 \{[^}]*font-size: 16px;[^}]*font-weight: 600/)
  assert.match(styles, /\.radar-tab \{[^}]*min-height: 40px/)
  assert.match(styles, /\.radar-tab\[aria-selected="true"\] \{[^}]*border-bottom-color: var\(--radar-accent\);[^}]*font-weight: 600/)
  assert.doesNotMatch(`${markup}${styles}${panelSource}`, /sidebarStickyTop|applySidebarLayout|--radar-sidebar-top|radar-sidebar/)

  const contrast = (foreground: string, background: string) => {
    const luminance = (hex: string) => {
      const channels = hex.match(/[\da-f]{2}/gi)!.map(value => parseInt(value, 16) / 255)
      const linear = channels.map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
      return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722
    }
    const pair = [luminance(foreground), luminance(background)].sort((a, b) => b - a)
    return (pair[0] + 0.05) / (pair[1] + 0.05)
  }
  const token = (block: string, name: string) => block.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1]?.trim() ?? ''
  const light = styles.match(/:root \{([^}]+)\}/)?.[1] ?? ''
  const dark = styles.match(/:root\[data-theme="dark"\] \{([^}]+)\}/)?.[1] ?? ''
  for (const block of [light, dark]) {
    const muted = token(block, '--radar-muted') === 'var(--radar-secondary)' ? token(block, '--radar-secondary') : token(block, '--radar-muted')
    assert.ok(contrast(muted, token(block, '--radar-bg')) >= 4.5, 'muted text meets 4.5:1 contrast')
  }
})

test('Update Radar actions use the pill token while cards and row controls keep their existing radii', () => {
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.match(styles, /--radar-radius-pill:\s*999px;/)
  assert.match(styles, /^button \{[^}]*border-radius:\s*var\(--radar-radius-pill\);[^}]*padding:\s*0 var\(--radar-gap-3\);/m)
  assert.match(styles, /\.theme-toggle \{[^}]*border-radius:\s*50%;[^}]*\}/)
  assert.match(styles, /\.toolbar-main \.search-field input \{[^}]*border-radius:\s*var\(--radar-radius-pill\);/)
  assert.match(styles, /\.filter-toggle,\s*\.time-mode \{[^}]*min-height:\s*36px;[^}]*padding:\s*0 var\(--radar-gap-3\);[^}]*border-radius:\s*var\(--radar-radius-pill\);/)
  assert.match(styles, /\.overview-all-updates,\s*\.overview-retry \{[^}]*padding:\s*0 var\(--radar-gap-3\);[^}]*border-radius:\s*var\(--radar-radius-pill\);/)
  assert.match(styles, /\.attention-filter-chip \{[^}]*min-height:\s*36px;[^}]*padding:\s*0 var\(--radar-gap-3\);[^}]*border-radius:\s*var\(--radar-radius-pill\);/)
  assert.match(styles, /\.retry-button \{[^}]*min-height:\s*36px;[^}]*padding-inline:\s*var\(--radar-gap-3\);/)
  assert.match(styles, /\.message-meta \.source-button \{[^}]*min-height:\s*36px;[^}]*padding-inline:\s*var\(--radar-gap-3\);/)
  assert.match(styles, /\.type-chip \{[^}]*min-height:\s*36px;[^}]*padding:\s*0 var\(--radar-gap-3\);[^}]*border-radius:\s*var\(--radar-radius-pill\);/)
  assert.match(styles, /\.official-record \{[^}]*border-radius:\s*8px;/s)
  assert.match(styles, /\.summary-card \{[^}]*border-radius:\s*8px;/s)
  assert.match(styles, /\.update-type-chip \{[^}]*border-radius:\s*4px;/)
  assert.match(styles, /button:focus-visible,[\s\S]*?outline:\s*3px solid var\(--radar-accent\);\s*outline-offset:\s*2px;/)
  assert.match(styles, /@media \(forced-colors: active\)[\s\S]*?button, input, select,[\s\S]*?border-color:\s*CanvasText;/)
})

test('Phase 5a important update metadata has no decorative trailing separator', () => {
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  const renderHighlights = panelFunctionSource('renderOverviewHighlights')
  assert.doesNotMatch(styles, /\.overview-highlight-source::after/)
  assert.match(renderHighlights, /appendText\(button, 'span', 'overview-highlight-source', sourceLabel\(first\)\)/)
})

test('Phase 5b summary statistics stay in one row and retain full labels', () => {
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  assert.match(styles, /\.summary-grid \{ display: grid; grid-template-columns: repeat\(3, minmax\(0, 1fr\)\);/)
  assert.match(styles, /\.summary-card \{[^}]*flex-direction: column;[^}]*min-height: 56px/)
  assert.match(styles, /\.summary-copy strong \{[^}]*overflow: visible[^}]*white-space: nowrap/)
  assert.doesNotMatch(markup + styles, /summary-icon|grid-template-columns:\s*minmax\(0, 1fr\);[^}]*summary-grid/)
})

test('Phase 5c narrow update toolbar gives search a full row within the sticky height budget', () => {
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.match(styles, /@media \(max-width: 390px\)[\s\S]*?grid-template-areas: "search search" "filter time"/)
  assert.match(styles, /\.toolbar-main \.search-field \{ grid-area: search; width: 100%; \}/)
  assert.match(styles, /\.filter-toggle \{ grid-area: filter;/)
  assert.match(styles, /\.time-mode \{ grid-area: time;/)
  const tabDeclarations = styles.match(/\.radar-tabs \{([^}]*)\}/)?.[1] ?? ''
  const toolbarDeclarations = styles.match(/\.toolbar \{([^}]*)\}/)?.[1] ?? ''
  const inputDeclarations = styles.match(/\.toolbar input,\s*\.toolbar select \{([^}]*)\}/)?.[1] ?? ''
  const controlsDeclarations = styles.match(/\.filter-toggle,\s*\.time-mode \{([^}]*)\}/)?.[1] ?? ''
  const mobileRowGap = styles.match(/@media \(max-width: 390px\)[\s\S]*?\.toolbar-main\s*\{[^}]*gap:\s*(\d+)px/)
  const gapToken = Number(styles.match(/--radar-gap-2:\s*(\d+)px/)?.[1] ?? 0)
  const tabHeight = Number(tabDeclarations.match(/min-height:\s*(\d+)px/)?.[1] ?? 0)
  const toolbarPadding = toolbarDeclarations.includes('padding: var(--radar-gap-2)') ? gapToken : 0
  const toolbarBorder = Number(toolbarDeclarations.match(/border:\s*(\d+)px/)?.[1] ?? 0)
  const searchHeight = Number(inputDeclarations.match(/min-height:\s*(\d+)px/)?.[1] ?? 0)
  const controlsHeight = Number(controlsDeclarations.match(/min-height:\s*(\d+)px/)?.[1] ?? 0)
  const rowGap = Number(mobileRowGap?.[1] ?? 0)
  const stickyHeightAt278px = tabHeight + (toolbarPadding * 2) + (toolbarBorder * 2) + searchHeight + rowGap + controlsHeight
  assert.ok(stickyHeightAt278px <= 140, `tablist and toolbar total ${stickyHeightAt278px}px`)
})

test('Phase 5d Codex countdown keeps each number with its Chinese unit', () => {
  class TextNode {
    className = ''
    children: TextNode[] = []
    private ownText = ''
    constructor(text = '') { this.ownText = text }
    get textContent() { return this.ownText + this.children.map(child => child.textContent).join('') }
    set textContent(value: string) { this.ownText = value; this.children = [] }
    append(...nodes: TextNode[]) { this.children.push(...nodes) }
  }
  const appendHighlightedNumbers = runInNewContext(`(${panelFunctionSource('appendHighlightedNumbers')})`, {
    document: { createTextNode: (text: string) => new TextNode(text), createElement: () => new TextNode() },
  }) as (parent: TextNode, value: string) => void
  const countdown = new TextNode()
  appendHighlightedNumbers(countdown, '8 小時 2 天')
  assert.equal(countdown.textContent, '8 小時 2 天')
  assert.deepEqual(countdown.children.filter(child => child.className === 'codex-reset-value-group').map(child => child.textContent), ['8 小時', '2 天'])
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.match(styles, /\.codex-reset-value-group \{ white-space: nowrap; \}/)
})

test('Codex data source and retry stay on one final row', () => {
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  const sourceLine = panelFunctionSource('appendCodexSourceLine')
  assert.match(sourceLine, /資料來源：/)
  assert.match(sourceLine, /appendText\(row, 'a', 'codex-source-link', 'codex-resets\.com'\)/)
  assert.match(sourceLine, /createSourceRetryButton\(row, source\)/)
  assert.match(sourceLine, /codex-reset-source-error/)
  assert.match(panelFunctionSource('createSourceRetryButton'), /立即重試/)
  assert.match(styles, /\.codex-reset-source-line[^}]*font-size: 12px/)
  assert.doesNotMatch(panelSource, /appendCodexSourceDisclosure|appendCodexSourceAttribution|resetSources/)
})

test('Phase 5f global retry status separates English names from Chinese text', () => {
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  assert.match(panelFunctionSource('createSourceRetryButton'), /正在重新同步 \$\{source\.label/)
  assert.doesNotMatch(panelSource, /正在重新同步(?:Codex|Anthropic|OpenAI|來源)/)
})

test('panel theme keeps light or dark, otherwise follows the system, and applies data-theme', () => {
  const source = ['normalizePanelTheme', 'effectivePanelTheme', 'applyPanelTheme'].map(panelFunctionSource).join('\n')
  const theme = runInNewContext(`(() => { ${source}; return { normalizePanelTheme, effectivePanelTheme, applyPanelTheme } })()`) as any
  for (const value of ['light', 'dark']) assert.equal(theme.normalizePanelTheme(value), value)
  for (const value of [undefined, 'system', 'blue', 42]) assert.equal(theme.normalizePanelTheme(value), 'system')
  assert.equal(theme.effectivePanelTheme('system', true), 'dark')
  assert.equal(theme.effectivePanelTheme('system', false), 'light')
  assert.equal(theme.effectivePanelTheme('light', true), 'light')
  const root = { attrs: new Map<string, string>(), style: { colorScheme: '' },
    setAttribute(name: string, value: string) { this.attrs.set(name, value) }, removeAttribute(name: string) { this.attrs.delete(name) } }
  theme.applyPanelTheme('dark', root)
  assert.equal(root.attrs.get('data-theme'), 'dark'); assert.equal(root.style.colorScheme, 'dark')
  theme.applyPanelTheme('system', root)
  assert.equal(root.attrs.has('data-theme'), false); assert.equal(root.style.colorScheme, 'light dark')
})

test('appearance is a single toggle button that names the mode it switches to', () => {
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.match(markup, /<button id="theme-toggle" class="theme-toggle" type="button" data-mode="light" aria-label="切換為深色" title="切換為深色">/)
  assert.doesNotMatch(markup, /role="radiogroup"|appearance-option/)
  assert.match(markup, /class="icon-moon"[^>]*aria-hidden="true"/)
  assert.match(markup, /class="icon-sun"[^>]*aria-hidden="true"/)
  // 圖示表示按下後的模式：淺色顯示月亮、深色顯示太陽。
  assert.match(styles, /\.theme-toggle\[data-mode="dark"\] \.icon-sun \{ display: block; \}/)
  assert.match(panelSource, /const label = shown === 'dark' \? '切換為淺色' : '切換為深色'/)
  assert.match(panelSource, /selectPanelTheme\(elements\.themeToggle\.dataset\.mode === 'dark' \? 'light' : 'dark'\)/)
  assert.doesNotMatch(panelSource, /await api\.storage\.get\('panel-theme'\)/, 'theme read must not block panel startup')
})

test('Update Radar WAI-ARIA tabs have matching panels and default to overview', () => {
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  assert.equal((markup.match(/role="tablist"/g) ?? []).length, 1)
  assert.equal((markup.match(/role="tab"/g) ?? []).length, 3)
  assert.equal((markup.match(/role="tabpanel"/g) ?? []).length, 3)

  const tabs = [...markup.matchAll(/<button\b(?=[^>]*role="tab")[^>]*>[\s\S]*?<\/button>/g)].map(match => match[0])
  const panels = [...markup.matchAll(/<section\b(?=[^>]*role="tabpanel")[^>]*>/g)].map(match => match[0])
  const attribute = (element: string, name: string) => element.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1]
  assert.deepEqual(tabs.map(tab => attribute(tab, 'id')), ['tab-overview', 'tab-updates', 'tab-reset'])
  assert.deepEqual(panels.map(panel => attribute(panel, 'id')), ['panel-overview', 'panel-updates', 'panel-reset'])
  for (let index = 0; index < tabs.length; index += 1) {
    assert.equal(attribute(tabs[index], 'aria-controls'), attribute(panels[index], 'id'))
    assert.equal(attribute(panels[index], 'aria-labelledby'), attribute(tabs[index], 'id'))
    assert.equal(attribute(panels[index], 'tabindex'), '0')
  }
  assert.equal(attribute(tabs[0], 'aria-selected'), 'true')
  assert.equal(attribute(tabs[0], 'tabindex'), '0')
  assert.match(tabs[0], />總覽<\/button>/)
  for (const tab of tabs.slice(1)) {
    assert.equal(attribute(tab, 'aria-selected'), 'false')
    assert.equal(attribute(tab, 'tabindex'), '-1')
  }
  assert.doesNotMatch(panels[0], /\shidden(?:\s|>)/)
  assert.match(panels[1], /\shidden(?:\s|>)/)
  assert.match(panels[2], /\shidden(?:\s|>)/)
  assert.match(markup, /role="tablist" aria-label="更新雷達功能"/)
})

test('Update Radar tab controller defers stale panels and never reads storage or posts while switching', async () => {
  const createTabController = runInNewContext(`(${panelFunctionSource('createTabController')})`) as (options: Record<string, unknown>) => any
  const state = {
    radar: null as unknown,
    dataVersion: 0,
    activeTab: 'overview',
    tabRenderedVersion: { overview: -1, updates: -1, reset: -1 },
    tabScrollY: { overview: null as number | null, updates: null as number | null, reset: null as number | null },
    detail: null,
  }
  const renders = { overview: 0, updates: 0, reset: 0 }
  const scheduled: Array<() => void> = []
  let scrollY = 48
  const apiCalls = { storageGet: 0, postMessage: 0 }
  const api = {
    storage: { async get() { apiCalls.storageGet += 1; return { found: false } } },
    ui: { async postMessage() { apiCalls.postMessage += 1; return { delivered: true } } },
  }
  await api.storage.get()
  await api.storage.get()
  await api.ui.postMessage()
  const callsAtStartup = { ...apiCalls }
  const controller = createTabController({
    state,
    renderers: {
      overview: () => { renders.overview += 1 },
      updates: () => { renders.updates += 1 },
      reset: () => { renders.reset += 1 },
    },
    now: () => scrollY,
    schedule: (callback: () => void) => scheduled.push(callback),
    restoreScroll: (next: number) => { scrollY = next },
  })
  controller.renderCurrent()
  const switchTo = (id: string) => {
    controller.activateTab(id)
    scheduled.shift()?.()
  }
  scrollY = 120
  switchTo('updates')
  assert.equal(state.tabScrollY.overview, 120, 'leaving a tab saves the current document scroll position')
  assert.equal(scrollY, 0, 'a tab without a saved position starts at the top')
  scrollY = 240
  switchTo('overview')
  assert.equal(scrollY, 120, 'returning to a visited tab restores its saved position')
  for (const id of ['updates', 'reset', 'overview', 'updates', 'reset', 'overview', 'updates', 'reset', 'overview', 'updates']) switchTo(id)
  assert.deepEqual(apiCalls, callsAtStartup, 'tab switches make no API calls')

  switchTo('overview')
  const updatesBeforeState = renders.updates
  controller.receiveState({ updates: [{ id: 'fresh' }], sources: [] })
  assert.equal(state.dataVersion, 1)
  assert.deepEqual(state.radar, { updates: [{ id: 'fresh' }], sources: [] })
  assert.equal(renders.updates, updatesBeforeState, 'a background update leaves the inactive updates panel untouched')
  switchTo('updates')
  assert.equal(renders.updates, updatesBeforeState + 1, 'the stale panel renders exactly once when activated')
  switchTo('reset')
  const rendered = { ...renders }
  for (const id of ['reset', 'overview', 'updates', 'reset', 'overview', 'updates']) switchTo(id)
  assert.deepEqual(renders, rendered, 'switching without new data does not call any renderer')
  assert.deepEqual(apiCalls, callsAtStartup)
})

test('Update Radar overview highlights sort attention, near retirements, time, and position', () => {
  const source = [
    'updateDate', 'updateTimestamp', 'isXPost', 'groupKey', 'isCriticalChange', 'attentionSignal',
    'unitNeedsAttention', 'overviewHighlights',
  ].map(panelFunctionSource).join('\n')
  const overviewHighlights = runInNewContext(`(() => { const ATTENTION_WINDOW_DAYS = 14; ${source}\nreturn overviewHighlights })()`, { Date, Math, Number }) as (units: unknown[][], now: number, limit?: number) => unknown[][]
  const now = Date.parse('2026-11-04T12:00:00.000Z')
  const at = (days: number) => new Date(now + days * 86_400_000).toISOString().slice(0, 10)
  // 每張卡用不同來源：這裡只測排序，一個來源最多一格另有測試。
  const unit = (id: string, options: Record<string, unknown> = {}) => [{
    id,
    provider: 'openai',
    sourceId: `source-${id}`,
    changeType: 'improved',
    publishedAtTime: '2026-10-20T00:00:00.000Z',
    position: 10,
    ...options,
  }]
  const attentionPositionLate = unit('attention-position-8', { changeType: 'removed', publishedAtTime: '2026-10-30T00:00:00.000Z', position: 8 })
  const attentionPositionFirst = unit('attention-position-3', { changeType: 'deprecated', publishedAtTime: '2026-10-30T00:00:00.000Z', position: 3 })
  const attentionOlder = unit('attention-old', { changeType: 'removed', publishedAtTime: '2026-10-29T00:00:00.000Z', position: 1 })
  const retirementSoon = unit('retirement-soon', { publishedAtTime: '2026-10-01T00:00:00.000Z', position: 7, retirements: [{ date: at(10) }] })
  const fresh = unit('fresh', { publishedAtTime: '2026-11-03T00:00:00.000Z', position: 0 })
  const retirementFar = unit('retirement-far', { publishedAtTime: '2026-10-29T00:00:00.000Z', position: 2, retirements: [{ date: at(31) }] })
  const xPostUnit = unit('x-post', { provider: 'x', sourceId: 'x-thsottiaux', publishedAtTime: '2026-11-04T11:00:00.000Z' })
  const units = [fresh, xPostUnit, retirementFar, attentionPositionLate, retirementSoon, attentionOlder, attentionPositionFirst]

  const ordered = overviewHighlights(units, now, 10).map(entries => entries[0].id)
  assert.deepEqual(ordered, [
    'attention-position-3', 'attention-position-8', 'attention-old', 'retirement-soon', 'fresh', 'retirement-far',
  ])
  assert.deepEqual(overviewHighlights(units, now).map(entries => entries[0].id), ['attention-position-3', 'attention-position-8', 'attention-old'])
  assert.deepEqual(overviewHighlights(units, now, 2).map(entries => entries[0].id), ['attention-position-3', 'attention-position-8'])
  assert.deepEqual(overviewHighlights([], now), [])
})

test('overview highlights put each source first so several Claude Code versions do not push out other AIs, then fill the rest', () => {
  const source = [
    'updateDate', 'updateTimestamp', 'isXPost', 'groupKey', 'isCriticalChange', 'attentionSignal',
    'unitNeedsAttention', 'overviewHighlights',
  ].map(panelFunctionSource).join('\n')
  const overviewHighlights = runInNewContext(`(() => { const ATTENTION_WINDOW_DAYS = 14; ${source}\nreturn overviewHighlights })()`, { Date, Math, Number }) as (units: unknown[][], now: number, limit?: number) => Array<Array<{ id: string }>>
  const now = Date.parse('2026-12-22T12:00:00.000Z')
  const release = (version: string, daysAgo: number) => [{
    id: `cc-${version}`, provider: 'anthropic', sourceId: 'claude-code', changeType: 'removed', version, position: 0,
    publishedAtTime: new Date(now - daysAgo * 86_400_000).toISOString(),
  }]
  const shutdown = [{
    id: 'gemini-shutdown', provider: 'google', sourceId: 'gemini-api', changeType: 'deprecated', position: 0,
    publishedAtTime: new Date(now - 7 * 86_400_000).toISOString(),
  }]
  const fineTuning = [{
    id: 'openai-shutdown', provider: 'openai', sourceId: 'openai-api', changeType: 'deprecated', position: 0,
    publishedAtTime: new Date(now - 7.5 * 86_400_000).toISOString(),
  }]
  const units = [release('v2.1.354', 1), release('v2.1.353', 4), release('v2.1.352', 5), shutdown, fineTuning]
  assert.deepEqual(overviewHighlights(units, now).map(unit => unit[0].id), ['cc-v2.1.354', 'gemini-shutdown', 'openai-shutdown'])
  // 只開 Claude：以同來源的其他版本補滿，不空格。
  assert.deepEqual(overviewHighlights(units.slice(0, 3), now).map(unit => unit[0].id), ['cc-v2.1.354', 'cc-v2.1.353', 'cc-v2.1.352'])
  // 只開一個 AI 時，需留意的卡片不能被一般卡片擠掉（審查實例：只開 Gemini 原本 3 則需留意，只開 OpenAI 原本 2 則需留意加 1 則一般）。
  const card = (id: string, sourceId: string, changeType: string, daysAgo: number) => [{
    id, provider: 'google', sourceId, changeType, position: 0,
    publishedAtTime: new Date(now - daysAgo * 86_400_000).toISOString(),
  }]
  const geminiOnly = [
    card('cli-fixed', 'gemini-cli', 'fixed', 0.5),
    card('api-shutdown-1', 'gemini-api', 'deprecated', 2),
    card('api-shutdown-2', 'gemini-api', 'removed', 3),
    card('api-shutdown-3', 'gemini-api', 'deprecated', 4),
  ]
  assert.deepEqual(overviewHighlights(geminiOnly, now).map(unit => unit[0].id), ['api-shutdown-1', 'api-shutdown-2', 'api-shutdown-3'])
  const openAiOnly = [
    card('api-new', 'openai-api', 'added', 0.5),
    card('api-retire', 'openai-api', 'deprecated', 2),
    card('deprecation', 'openai-deprecations', 'deprecated', 3),
    card('api-older', 'openai-api', 'improved', 4),
  ]
  assert.deepEqual(overviewHighlights(openAiOnly, now).map(unit => unit[0].id), ['api-retire', 'deprecation', 'api-new'])
  // 需留意的第二張仍排在別的來源的一般卡片前面。
  const mixed = [release('v2.1.354', 1), release('v2.1.353', 4), card('cli-fixed', 'gemini-cli', 'fixed', 0.5)]
  assert.deepEqual(overviewHighlights(mixed, now).map(unit => unit[0].id), ['cc-v2.1.354', 'cc-v2.1.353', 'cli-fixed'])
})

test('overview ranking and attention-only filtering share the same current-card decision', () => {
  const source = [
    'updateDate', 'updateTimestamp', 'isXPost', 'groupKey', 'isCriticalChange', 'attentionSignal',
    'unitNeedsAttention', 'overviewHighlights',
  ].map(panelFunctionSource).join('\n')
  const helpers = runInNewContext(`(() => { const ATTENTION_WINDOW_DAYS = 14; ${source}\nreturn { unitNeedsAttention, overviewHighlights } })()`, { Date, Math, Number }) as {
    unitNeedsAttention: (unit: unknown[], now: number) => boolean,
    overviewHighlights: (units: unknown[][], now: number, limit: number) => unknown[][],
  }
  const now = Date.parse('2026-11-04T12:00:00.000Z')
  const update = (id: string, daysAgo: number, changeType: string, position: number) => ({
    id,
    provider: 'openai',
    sourceId: `source-${id}`,
    changeType,
    publishedAtTime: new Date(now - daysAgo * 86_400_000).toISOString(),
    position,
  })
  const oldAttention = [update('old-attention', 15, 'deprecated', 0)]
  const freshAttention = [update('fresh-attention', 3, 'deprecated', 50)]
  const recentNormal = [update('recent-normal', 1, 'improved', 99)]
  const units = [oldAttention, freshAttention, recentNormal]
  assert.deepEqual(helpers.overviewHighlights(units, now, 3).map(unit => unit[0].id), [
    'fresh-attention', 'recent-normal', 'old-attention',
  ])

  const matchesFilters = runInNewContext(`(${panelFunctionSource('matchesFilters')})`, {
    state: { day: null, attentionOnly: true },
    elements: {
      provider: { value: '' }, category: { value: '' }, changeType: { value: '' }, search: { value: '' },
    },
    isXPost: (item: any) => item.provider === 'x',
    heatDateKey: () => '',
    unitNeedsAttention: helpers.unitNeedsAttention,
  }) as (item: unknown, unit: unknown[], now: number) => boolean
  assert.equal(matchesFilters(oldAttention[0], oldAttention, now), false, 'an expired card is hidden by attention-only')
  assert.equal(matchesFilters(freshAttention[0], freshAttention, now), true, 'a current card remains visible by attention-only')
})

test('Update Radar attention-only is a counted, clearable card-level filter', () => {
  const context = {
    state: { day: null as string | null, attentionOnly: true },
    elements: {
      search: { value: '' }, provider: { value: '' }, category: { value: '' }, changeType: { value: '' },
    },
  }
  const appliedFilterCount = runInNewContext(`(${panelFunctionSource('appliedFilterCount')})`, context) as () => number
  assert.equal(appliedFilterCount(), 1)
  const clearUpdateFilters = runInNewContext(`(${panelFunctionSource('clearUpdateFilters')})`, context) as () => void
  clearUpdateFilters()
  assert.equal(context.state.attentionOnly, false)
  assert.equal(appliedFilterCount(), 0)

  const matchesFilters = runInNewContext(`(${panelFunctionSource('matchesFilters')})`, {
    state: { day: null, attentionOnly: true },
    elements: {
      provider: { value: '' }, category: { value: '' }, changeType: { value: '' }, search: { value: '' },
    },
    isXPost: (update: any) => update.provider === 'x',
    heatDateKey: () => '',
    unitNeedsAttention: (unit: any[]) => unit.some(update => ['removed', 'deprecated'].includes(update.changeType)),
  }) as (update: unknown, unit: unknown[]) => boolean
  const grouped = [{ id: 'release-added', changeType: 'added' }, { id: 'release-removed', changeType: 'removed' }]
  assert.equal(matchesFilters(grouped[0], grouped), true, 'a qualifying grouped card remains visible as one unit')
  assert.equal(matchesFilters(grouped[0], [grouped[0]]), false, 'a non-attention card is excluded')
})

test('Update Radar overview contains only the summary and source disclosure surface', () => {
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  const overviewStart = markup.indexOf('<section id="panel-overview"')
  const updatesStart = markup.indexOf('<section id="panel-updates"')
  assert.ok(overviewStart >= 0 && updatesStart > overviewStart)
  const overview = markup.slice(overviewStart, updatesStart)
  assert.doesNotMatch(overview, /id="updates"|id="heatmap"|codex-reset-facts/)
  assert.match(overview, /id="overview-alerts"[^>]*aria-label="更新警示"/)
  assert.match(overview, /id="overview-count-button"[^>]*type="button"/)
  assert.match(overview, /id="overview-attention-button"[^>]*type="button"/)
  assert.match(overview, /id="overview-sources-button"[^>]*type="button"/)
  assert.match(overview, /id="codex-overview-status"[^>]*type="button"/)
  assert.match(overview, /id="overview-highlights-list"/)
  assert.match(markup, /id="attention-only" type="checkbox"/)
  assert.match(markup, /id="active-filter-chips"/)
})

test('Update Radar desktop summary numbers and labels remain untruncated', () => {
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.match(styles, /\.summary-copy strong\s*\{[^}]*overflow:\s*visible[^}]*text-overflow:\s*clip[^}]*white-space:\s*nowrap/s)
  assert.match(styles, /\.summary-copy > span\s*\{[^}]*overflow:\s*visible[^}]*text-overflow:\s*clip[^}]*white-space:\s*nowrap/s)
  assert.match(styles, /\.summary-grid \{ display: grid; grid-template-columns: repeat\(3, minmax\(0, 1fr\)\);/)
  assert.match(styles, /\.summary-card \{[^}]*min-height: 56px/)
  assert.doesNotMatch(styles, /@media[^{}]*\{[^}]*\.summary-grid[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/s)
  assert.doesNotMatch(styles, /\.summary-icon/)
})

test('Update Radar disclosure chevron is SVG only and legacy details rules are removed', () => {
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  assert.match(panelSource, /createIcon\('chevron', 'disclosure-chevron'\)/)
  assert.match(styles, /\.disclosure-button\[aria-expanded="true"\] \.disclosure-chevron\s*\{\s*transform:\s*rotate\(180deg\);\s*\}/)
  assert.doesNotMatch(styles, /\.disclosure-chevron\s*\{[^}]*border-(?:right|bottom)/s)
  assert.doesNotMatch(styles, /\.status-summary|\.status-panel\[open\].*disclosure-chevron|::-webkit-details-marker/)
  assert.match(styles, /\.disclosure-button \.disclosure-chevron\s*\{[^}]*transition:\s*transform\s+0\.15s\s+ease/)
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*transition:\s*none !important;/)
})

test('Update Radar compact overview highlights put metadata and title on separate lines', () => {
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const compactOverview = styles.match(/@media \(max-width: 430px\) \{([\s\S]*?)\n\}/)?.[1] ?? ''
  assert.match(compactOverview, /\.overview-highlight-row\s*\{[^}]*grid-template-areas:[\s\S]*?"source right"\s*"title title"/)
  assert.doesNotMatch(styles, /\.overview-highlight-source::after/)
  assert.match(styles, /\.overview-highlight-version\s*\{[^}]*text-overflow:\s*clip[^}]*white-space:\s*nowrap/)
  assert.match(panelSource, /appendText\(right, 'time', 'overview-highlight-time'/)
})

test('Update Radar disclosure keeps aria state, region links, and native button activation in sync', () => {
  class DisclosureElement {
    id = ''
    type = ''
    className = ''
    textContent = ''
    hidden = false
    children: DisclosureElement[] = []
    attributes = new Map<string, string>()
    listeners = new Map<string, () => void>()
    setAttribute(name: string, value: string) { this.attributes.set(name, value) }
    getAttribute(name: string) { return this.attributes.get(name) ?? null }
    append(...children: DisclosureElement[]) { this.children.push(...children) }
    prepend(child: DisclosureElement) { this.children.unshift(child) }
    addEventListener(name: string, listener: () => void) { this.listeners.set(name, listener) }
  }
  const context: Record<string, any> = {
    document: { createElement: () => new DisclosureElement() },
    state: { disclosures: new Map<string, boolean>(), expanded: new Set<string>() },
    createIcon: (_name: string, className: string) => {
      const icon = new DisclosureElement()
      icon.className = className
      return icon
    },
  }
  context.appendText = runInNewContext(`(${panelFunctionSource('appendText')})`, context)
  const createDisclosure = runInNewContext(`(${panelFunctionSource('createDisclosure')})`, context) as (options: Record<string, unknown>) => any
  const disclosure = createDisclosure({ id: 'source-status', title: '來源狀態', meta: '2 個失敗', tone: 'danger' })
  const { button, region } = disclosure
  assert.equal(button.type, 'button', 'native button Enter/Space activation is retained')
  assert.equal(button.getAttribute('aria-expanded'), 'false')
  assert.equal(region.hidden, true)
  assert.equal(button.getAttribute('aria-controls'), region.id)
  assert.equal(region.getAttribute('aria-labelledby'), button.id)
  assert.equal(button.children[1].className, 'disclosure-meta disclosure-meta-danger')
  assert.equal(region.children.includes(button.children[1]), false, 'collapsed failure meta remains outside the region')
  button.listeners.get('click')?.()
  assert.equal(button.getAttribute('aria-expanded'), 'true')
  assert.equal(region.hidden, false)
  assert.equal(context.state.disclosures.get('source-status'), true)
  button.listeners.get('click')?.()
  assert.equal(button.getAttribute('aria-expanded'), 'false')
  assert.equal(region.hidden, true)
  assert.equal(context.state.disclosures.get('source-status'), false)
  assert.match(panelFunctionSource('createDisclosure'), /button\.type = 'button'/)

  const unitKey = 'release:v2.1.316'
  const cardDisclosure = createDisclosure({
    id: 'update-release-v2-1-316', title: '更新內容', meta: '', buttonText: '展開', expandedText: '收合',
    open: context.state.expanded.has(unitKey), onToggle: (expanded: boolean) => {
      if (expanded) context.state.expanded.add(unitKey)
      else context.state.expanded.delete(unitKey)
    },
  })
  cardDisclosure.button.listeners.get('click')?.()
  assert.equal(context.state.expanded.has(unitKey), true, 'card expansion is stored under its stable unitKey')
  const redrawnCardDisclosure = createDisclosure({
    id: 'update-release-v2-1-316', title: '更新內容', meta: '', buttonText: '展開', expandedText: '收合',
    open: context.state.expanded.has(unitKey), onToggle: (expanded: boolean) => {
      if (expanded) context.state.expanded.add(unitKey)
      else context.state.expanded.delete(unitKey)
    },
  })
  assert.equal(redrawnCardDisclosure.button.getAttribute('aria-expanded'), 'true', 'a redraw restores the expanded state')
  assert.equal(redrawnCardDisclosure.region.hidden, false)

  const renderOverview = panelFunctionSource('renderOverview')
  assert.match(renderOverview, /failedCount\s*\?\s*`\$\{failedCount\} 個失敗/u)
  assert.ok(renderOverview.indexOf("disclosure.root.querySelector('.disclosure-meta')") < renderOverview.indexOf("appendText(disclosure.region, 'p'"))
})

test('Codex reset page shows reset facts and a single data source line', () => {
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  const spotlight = panelFunctionSource('renderSpotlight')
  const sourceLine = panelFunctionSource('appendCodexSourceLine')
  assert.match(markup, /id="reset-spotlight-heading"[^>]*>Codex 重設/)
  assert.match(spotlight, /formatTimeSinceReset\(reset\.stats\.lastResetAt\)/)
  assert.match(spotlight, /formatScheduledCountdown\(scheduledAt\)/)
  assert.match(panelFunctionSource('formatScheduledCountdown'), /預定時間已到，等待狀態更新/)
  assert.ok(spotlight.includes("['上次重設時間', formatAbsoluteResetTime(reset.stats.lastResetAt)]"))
  assert.ok(spotlight.includes("['重設類型', latestReset?.resetType"))
  assert.ok(spotlight.includes("['累計次數', `${reset.stats.total} 次`]"))
  assert.match(spotlight, /factRows\.push\(\['預定時間'/)
  assert.match(sourceLine, /資料來源：/)
  assert.match(sourceLine, /codex-resets.com/)
  assert.match(sourceLine, /createSourceRetryButton\(row, source\)/)
  assert.match(sourceLine, /讀取失敗/)
  assert.match(panelFunctionSource('createSourceRetryButton'), /dispatchSyncRequest\([\s\S]*?type: 'radar:retry-source'/)
  assert.match(panelFunctionSource('renderSources'), /createSourceRetryButton\(actions, source\)/)
  assert.match(spotlight, /讀取失敗，顯示上次的資料。/)
  assert.match(spotlight, /無法讀取 Codex 重設資料，請稍後再試。/)
  assert.ok(panelFunctionSource('renderSpotlightSkeleton').includes("for (const width of ['78%', '54%', '36%'])"))
  assert.match(spotlight, /main\.append\(facts\)\s*appendCodexResetAnnouncement\(main, latestReset\)/)
  assert.doesNotMatch(spotlight, /最新狀態|已排定重設|renderXPost|findResetPost|disclosure/)
  assert.doesNotMatch(panelSource, /findResetPost|renderCodexResetPost|appendCodexSourceDisclosure|查看 Codex 重設|message-reset-action/)
  assert.doesNotMatch(styles, /spotlight-flag|codex-reset-post|codex-reset-disclosure|message-reset-action/)
  assert.match(styles, /.codex-reset-source-line[^}]*font-size: 12px/)
  assert.match(styles, /\.codex-reset-source-error[^}]*color: var\(--radar-danger\)/)
})

test('Codex reset card shows the latest announcement as an X post from codex-resets.com', () => {
  type MockNode = { tagName: string, className: string, children: MockNode[], attributes: Map<string, string>, setAttribute(name: string, value: string): void, append(...nodes: MockNode[]): void }
  const createNode = (tagName: string, className: string): MockNode => ({
    tagName, className, children: [], attributes: new Map(),
    setAttribute(name, value) { this.attributes.set(name, value) },
    append(...nodes) { this.children.push(...nodes) },
  })
  const posts: Array<{ update: Record<string, unknown>, role: string, options: Record<string, unknown> }> = []
  const context: Record<string, unknown> = {
    appendText: (parent: MockNode, tagName: string, className: string) => {
      const node = createNode(tagName, className)
      parent.children.push(node)
      return node
    },
    renderXPost: (update: Record<string, unknown>, role: string, options: Record<string, unknown>) => {
      posts.push({ update: { ...update }, role, options: { ...options } })
      return createNode('div', 'message-row provider-x')
    },
  }
  context.announcementText = runInNewContext(`(${panelFunctionSource('announcementText')})`, context)
  const appendAnnouncement = runInNewContext(`(${panelFunctionSource('appendCodexResetAnnouncement')})`, context) as
    (parent: MockNode, latestReset: unknown) => void

  const parent = createNode('div', '')
  appendAnnouncement(parent, {
    text: '  Back to 100%. What will you do this weekend? https://t.co/gjEoQM5ZWq  ', announcedAt: '2026-12-19T22:21:11.000Z',
    sourceUrl: 'https://x.com/thsottiaux/status/2134413765903069224',
  })
  const section = parent.children[0]
  assert.equal(section?.className, 'codex-reset-announcement')
  assert.equal(section?.attributes.get('aria-label'), '最近一則重設公告')
  assert.equal(section?.children[0]?.className, 'message-row provider-x')
  assert.deepEqual(posts, [{
    update: {
      provider: 'x', summary: 'Back to 100%. What will you do this weekend?', publishedAtTime: '2026-12-19T22:21:11.000Z',
      sourceUrl: 'https://x.com/thsottiaux/status/2134413765903069224',
    },
    role: 'root',
    options: { showUnavailableLink: false, typeLabel: '重設公告' },
  }])

  const empty = createNode('div', '')
  appendAnnouncement(empty, { text: '   ', announcedAt: '2026-12-19T22:21:11.000Z' })
  appendAnnouncement(empty, { text: 'https://t.co/OX5wriCWkq https://t.co/ShlqcmZSAj', announcedAt: '2026-12-19T22:21:11.000Z' })
  appendAnnouncement(empty, null)
  assert.equal(empty.children.length, 0)
  assert.equal(posts.length, 1)

  const announcementText = context.announcementText as (value: unknown) => string
  assert.equal(announcementText('Happy GPT-6.3 Astra day. Reset landed. https://t.co/OX5wriCWkq https://t.co/ShlqcmZSAj'), 'Happy GPT-6.3 Astra day. Reset landed.')
  assert.equal(announcementText('Line one https://t.co/abc\nLine two'), 'Line one\nLine two')
  assert.equal(announcementText('See https://example.com/docs'), 'See https://example.com/docs', 'only t.co short links are removed')
  assert.equal(announcementText(42), '')

  assert.match(panelFunctionSource('renderXPost'), /typeLabel = role === 'self-reply' \? '續文' : '貼文'/)
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.match(styles, /\.codex-reset-announcement\s*\{[^}]*border-top: 1px solid var\(--radar-border-soft\)/)
})

test('Codex summary and @thsottiaux today are independent overview rows', () => {
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  const overviewStart = markup.indexOf('<section id="panel-overview"')
  const updatesStart = markup.indexOf('<section id="panel-updates"')
  const overview = markup.slice(overviewStart, updatesStart)
  const codexIndex = overview.indexOf('id="codex-overview-status"')
  const highlightsIndex = overview.indexOf('class="overview-highlights"')
  const xSummaryIndex = overview.indexOf('class="x-summary-section"')
  assert.ok(codexIndex >= 0 && highlightsIndex > codexIndex && xSummaryIndex > highlightsIndex)
  assert.match(overview, /id="x-summary-section" class="x-summary-section" aria-label="X 今日"/)
  assert.match(overview, /<span id="x-summary-text"><\/span>/)
  assert.match(panelFunctionSource('renderXProfileLabels'), /setAttribute\('aria-label', `\$\{label\} 今日`\)/)
  assert.doesNotMatch(overview, /overview-codex-group|Codex 重設 · @thsottiaux/)
  assert.match(panelFunctionSource('renderOverviewCodexStatus'), /Codex 重設 · \$\{distance\} · 共 \$\{reset\.stats\?\.total \?\? 0\} 次/)
  assert.match(panelFunctionSource('renderOverview'), /todayXPosts = updates\.filter\(update => isXPost\(update\) && heatDateKey\(update\) === todayKey\)/)
  assert.doesNotMatch(panelFunctionSource('renderOverview'), /findResetPost|resetPostIsToday|Codex 重設.*@thsottiaux/)
  assert.match(panelFunctionSource('renderOverviewCodexStatus'), /Codex 重設 ·/)
  assert.doesNotMatch(panelFunctionSource('renderXPost'), /Codex 重設|resetType|查看 Codex 重設/)
  assert.match(styles, /grid-template-areas: "alerts" "summary" "codex" "highlights" "x-summary" "sources"/)
  assert.match(styles, /.overview-grid > #codex-overview-status { grid-area: codex; }/)
  assert.match(styles, /.overview-grid > .x-summary-section { grid-area: x-summary; }/)
})

test('Codex reset source validation drops invalid source URLs without losing reset facts', () => {
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const reset = parseCodexResetsStatus(codexResetPayload({ sourceUrl: 'https://x.com/ajambrosino/status/2115330127886463244' }), FIXED_NOW)
  assert.ok(reset)
  assert.equal(reset?.latestReset.sourceUrl, undefined)
  const accepted = parseCodexResetsStatus(codexResetPayload({ sourceUrl: 'https://x.com/thsottiaux/status/2115330127886463244' }), FIXED_NOW)
  assert.equal(accepted?.latestReset.sourceUrl, 'https://x.com/thsottiaux/status/2115330127886463244')
  assert.ok(panelSource.includes('function safeSourceUrl(value)'))
  assert.match(panelFunctionSource('safeSourceUrl'), /const username = xProfileUsername\(\)/)
  assert.doesNotMatch(panelSource, /safeSourceUrl\(latestReset\?\.sourceUrl\)/)
})

test('Update Radar Phase 3 cards use one disclosure and retain accessible unit identity', () => {
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  const cardFunctions = ['renderOfficialUpdate', 'renderChangeGroup', 'renderRetirement', 'renderThread']
  for (const name of cardFunctions) {
    const source = panelFunctionSource(name)
    assert.ok((source.match(/createDisclosure\(/g) ?? []).length <= 1, `${name} adds at most one disclosure`)
    assert.doesNotMatch(source, /article\.addEventListener\('click'/, `${name} leaves card background non-clickable`)
    if (source.includes('article.append(flags)')) {
      assert.ok(source.indexOf('article.append(flags)') < source.indexOf('article.append(disclosure.root)'), `${name} keeps warning metadata outside the region`)
    }
    if (source.includes('update-attention')) {
      assert.ok(source.indexOf('update-attention') < source.indexOf('createDisclosure('), `${name} keeps attention markers outside the region`)
    }
  }
  assert.match(panelSource, /card\.dataset\.unitKey = unitKey/)
  assert.match(panelSource, /button\.setAttribute\('aria-controls', `\$\{id\}-region`\)/)
  assert.match(panelSource, /region\.id = `\$\{id\}-region`/)
  assert.match(panelSource, /region\.setAttribute\('aria-labelledby', button\.id\)/)
  assert.doesNotMatch(panelSource, /document\.createElement\(['"]details['"]\)|document\.createElement\(['"]summary['"]\)/)
  assert.doesNotMatch(styles, /\.update-details|\.details-content|::-webkit-details-marker|(?:^|,\s*)summary:focus-visible/m)
  assert.doesNotMatch(panelFunctionSource('renderXUpdate'), /createDisclosure\(/, 'a standalone @thsottiaux post is shown without a disclosure')
  assert.match(panelFunctionSource('renderThread'), /buttonText: `\$\{replies\.length\} 則續文`/)
  assert.match(panelFunctionSource('renderThread'), /thread-timeline/)
})

test('Update Radar expanded unit keys survive redraws and are pruned only when data removes the card', () => {
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const receiveStateStart = panelSource.lastIndexOf('function receiveState(rawRadar)')
  const receiveStateEnd = panelSource.indexOf('\n}\n', receiveStateStart)
  const receiveStateSource = panelSource.slice(receiveStateStart, receiveStateEnd + 2)
  const source = ['isXPost', 'findThreadRootId', 'groupKey', 'byPosition', 'groupUpdates'].map(panelFunctionSource).join('\n') + `\n${receiveStateSource}`
  const state = { expanded: new Set(['release:claude-code:v2.1.316', 'update:keep', 'update:gone']) }
  const receiveState = runInNewContext(`(() => { ${source}\nreturn receiveState })()`, {
    state,
    tabController: { receiveState: (radar: unknown) => radar },
    renderXProfileLabels: () => {},
    visibleRadarState: (radar: unknown) => radar,
    expandRadarState: (radar: unknown) => radar,
    renderAiVisibility: () => {},
    elements: { tabs: { reset: { hidden: false } } },
    activateTab: () => {},
  }) as (radar: unknown) => unknown
  const radar = { updates: [
    { id: 'release-item', sourceId: 'claude-code', version: 'v2.1.316', position: 0 },
    { id: 'keep', sourceId: 'openai-api', position: 1 },
  ] }
  assert.equal(receiveState(radar), radar)
  assert.deepEqual([...state.expanded].sort(), ['release:claude-code:v2.1.316', 'update:keep'])
})

test('Update Radar heatmap disclosure is collapsed by default and reflects a selected day', () => {
  const renderUpdatesTab = panelFunctionSource('renderUpdatesTab')
  const renderHeatmap = panelFunctionSource('renderHeatmap')
  assert.match(renderUpdatesTab, /title: '每日更新熱度 · 近 26 週'/)
  assert.match(renderUpdatesTab, /open: state\.disclosures\.get\(heatDisclosureId\) === true/)
  assert.match(renderUpdatesTab, /meta: state\.day \? `已選 \$\{month\}\/\$\{day\}` : ''/)
  assert.match(renderHeatmap, /heatMeta\.textContent = state\.day \? `已選 \$\{month\}\/\$\{day\}` : ''/)
})

test('Update Radar update cards hide the browser hint and keep the footer explanation', () => {
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.doesNotMatch(panelSource, /appendText\([^\n]*'source-note', '使用系統瀏覽器開啟'/)
  assert.match(panelSource, /button\.title = '使用系統瀏覽器開啟'/)
  assert.match(panelSource, /appendText\(row, 'span', 'source-note', ''\)/)
  assert.match(styles, /\.source-note:empty \{ display: none; \}/)
  assert.match(markup, /內容為官方原文，未經 AI 摘要；連結會在系統瀏覽器開啟。/)
  assert.match(styles, /footer \{[^}]*font-size: 12px/)
})

test('Update Radar keyboard tab navigation wraps, supports Home and End, and ignores other keys', () => {
  const nextTabIndex = runInNewContext(`(${panelFunctionSource('nextTabIndex')})`) as (key: string, current: number, count: number) => number | null
  assert.equal(nextTabIndex('ArrowLeft', 0, 3), 2)
  assert.equal(nextTabIndex('ArrowLeft', 2, 3), 1)
  assert.equal(nextTabIndex('ArrowRight', 2, 3), 0)
  assert.equal(nextTabIndex('ArrowRight', 0, 3), 1)
  assert.equal(nextTabIndex('Home', 2, 3), 0)
  assert.equal(nextTabIndex('End', 0, 3), 2)
  assert.equal(nextTabIndex('Enter', 0, 3), null)
  assert.equal(nextTabIndex('ArrowLeft', 0, 0), null)

  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  assert.doesNotMatch(panelFunctionSource('activateTab'), /postMessage/)
  assert.match(panelSource, /elements\.tabList\.addEventListener\('keydown'/)
  assert.match(panelSource, /elements\.tabs\[id\]\.focus\(\)/)
  assert.match(panelSource, /window\.scrollTo\(0, Math\.min\(scrollY, maxScrollY\)\)/, 'restoration clamps when the target content is shorter')
})

test('Update Radar reset timers follow their visible tab and removed preview toggles need no observer', () => {
  const syncLifecycleSource = panelFunctionSource('syncTabLifecycles')
  const overviewResetSource = panelFunctionSource('renderOverviewCodexStatus')
  const countdownTickSource = panelFunctionSource('tickCodexCountdown')
  assert.match(syncLifecycleSource, /const countdownVisible = !state\.detail && state\.activeTab === 'reset'/)
  assert.match(overviewResetSource, /Codex 重設 · \$\{distance\} · 共 \$\{reset\.stats\?\.total \?\? 0\} 次/)
  assert.match(countdownTickSource, /if \(state\.activeTab === 'reset'\)/)
  const cleared: number[] = []
  const timers: Array<{ id: number, callback: () => void }> = []
  let nextTimer = 1
  const context = {
    state: { activeTab: 'updates', detail: null },
    codexResetCountdownTick: () => {},
    codexResetCountdownTimer: 42,
    clearTimeout: (timer: number) => cleared.push(timer),
    setTimeout: (callback: () => void) => { const id = nextTimer++; timers.push({ id, callback }); return id },
    window: { matchMedia: () => ({ matches: false }) },
  }
  const syncTabLifecycles = runInNewContext(`(${syncLifecycleSource})`, context) as () => void
  syncTabLifecycles()
  assert.deepEqual(cleared, [42], 'leaving Codex tabs clears the countdown timer')
  assert.equal(context.codexResetCountdownTimer, null)
  context.state.activeTab = 'overview'
  syncTabLifecycles()
  assert.equal(timers.length, 0, 'the overview status does not run a countdown')
  context.state.activeTab = 'reset'
  context.codexResetCountdownTimer = null
  syncTabLifecycles()
  assert.equal(timers.length, 1, 'the Codex reset tab schedules the countdown')
  context.state.detail = { key: 'detail' }
  context.codexResetCountdownTimer = 55
  syncTabLifecycles()
  assert.equal(cleared.at(-1), 55, 'the detail subview pauses the countdown')

  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  assert.doesNotMatch(panelSource, /previewMeasurements|previewResizeObserver|observePreview/)
})

test('Update Radar uses sticky single-column tabs and removes sidebar layout code', () => {
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  const desktop = styles.match(/@media \(min-width: 900px\) \{([\s\S]*?)\n\}/)?.[1] ?? ''
  const narrowTabs = styles.match(/@media \(max-width: 300px\) \{([\s\S]*?)\n\}/)?.[1] ?? ''
  assert.match(markup, /<header class="radar-header">[\s\S]*<div id="radar-tabs" class="radar-tabs" role="tablist"/)
  assert.doesNotMatch(markup + styles, /radar-sticky-header/)
  const headerRule = styles.match(/\.radar-header \{([^}]*)\}/)?.[1] ?? ''
  const tabListRule = styles.match(/\.radar-tabs \{([^}]*)\}/)?.[1] ?? ''
  const scrollMarginRules = [...styles.matchAll(/([^{}]+)\{([^{}]*scroll-margin-top[^{}]*)\}/g)]
  assert.doesNotMatch(headerRule, /position:\s*sticky/)
  assert.match(tabListRule, /position:\s*sticky/)
  assert.match(tabListRule, /top:\s*0/)
  assert.match(tabListRule, /z-index:\s*6/)
  assert.match(tabListRule, /background:\s*var\(--radar-bg\)/)
  assert.match(tabListRule, /border-bottom:\s*1px solid/)
  assert.match(panelSource, /new ResizeObserver\(updateStickyMeasurements\)/)
  assert.match(panelSource, /stickyLayoutObserver\?\.observe\(elements\.tabList\)/)
  assert.doesNotMatch(panelSource, /stickyHeader/)
  assert.match(panelSource, /--radar-sticky-offset', `\$\{elements\.tabList\.getBoundingClientRect\(\)\.height\}px`/)
  assert.ok(scrollMarginRules.length > 0, 'scroll targets declare sticky-aware margins')
  for (const [, selector, declarations] of scrollMarginRules) {
    assert.match(declarations, /var\(--radar-sticky-offset\)/, `${selector.trim()} uses the tablist offset`)
  }
  assert.match(styles, /\.toolbar \{[^}]*top: var\(--radar-sticky-offset\);/)
  assert.match(styles, /\.radar-tab\[aria-selected="true"\] \{[^}]*border-bottom-color: var\(--radar-accent\);[^}]*font-weight: 600;/)
  const forcedColorsTab = styles.match(/\.radar-tab\[aria-selected="true"\] \{([^}]*)\}/g)?.at(-1) ?? ''
  assert.match(forcedColorsTab, /border-bottom: 2px solid Highlight/)
  assert.match(forcedColorsTab, /outline: 2px solid Highlight/)
  assert.match(forcedColorsTab, /font-weight: 600/)
  assert.match(narrowTabs, /\.radar-tab-count \{ display: none; \}/)
  // 電腦版和宿主其他頁籤一樣吃滿插件區，不能再出現最大寬度的上限。
  assert.match(desktop, /main\.radar-shell \{ width: 100%;/)
  assert.match(desktop, /\.tab-panel, \.updates-panel, \.reset-panel, \.change-detail \{ width: 100%; max-width: none; \}/)
  assert.doesNotMatch(desktop, /width: min\(100%, \d+px\)/)
  assert.doesNotMatch(desktop, /grid-template-columns: 368px/)
  assert.match(desktop, /\.overview-grid \{[^}]*grid-template-areas:/s, 'the overview alone uses the required two-column desktop layout')
  assert.doesNotMatch(markup + styles + panelSource, /radar-sidebar|sidebarStickyTop|applySidebarLayout|--radar-sidebar-top|data-sticky/)
  assert.doesNotMatch(styles, /overflow-y:\s*(?:auto|scroll)\b/)
  assert.match(styles, /\.update-list \{ scroll-margin-top: calc\(var\(--radar-sticky-offset\) \+ var\(--radar-toolbar-sticky-height\) \+ var\(--radar-gap-3\)\); \}/)
  assert.match(styles, /\.detail-bar \{[^}]*position: sticky;[^}]*top: var\(--radar-sticky-offset\);/)
  assert.match(panelFunctionSource('renderChangeDetail'), /elements\.tabList\.hidden = true/)
  assert.match(panelFunctionSource('renderChangeDetail'), /for \(const panel of Object\.values\(elements\.panels\)\) panel\.hidden = true/)
  assert.match(panelFunctionSource('closeChangeDetail'), /elements\.tabList\.hidden = false/)
  assert.match(panelSource, /tab\.setAttribute\('aria-selected', String\(selected\)\)[\s\S]*tab\.tabIndex = selected \? 0 : -1/)
  assert.match(panelSource, /document\.fonts\?\.ready\?\.then\(updateStickyMeasurements\)/)
})

const deprecationMarkdown = `
### 2026-10-01: GPT-5.3-Codex and TTS

The following models are deprecated and will be removed from the API.

| Shutdown date | Model / system                              | Recommended replacement |
| ------------- | ------------------------------------------- | ----------------------- |
| Apr 1, 2027   | \`gpt-5.3-codex\`                             | \`gpt-6-sol\`             |
| Jan 6, 2027   | GPT-4o mini (\`gpt-4o-mini\`) \\| \`tts-1\`    |                         |
`

test('deprecation tables become structured retirements and leave prose as the summary', () => {
  const rows = extractRetirements(deprecationMarkdown)
  assert.deepEqual(rows, [
    { model: 'gpt-5.3-codex', date: '2027-04-01', replacement: 'gpt-6-sol' },
    { model: 'GPT-4o mini (gpt-4o-mini) / tts-1', date: '2027-01-06', replacement: null },
  ])
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'openai-deprecations')!
  const [update] = parseDatedMarkdown(definition, deprecationMarkdown)
  assert.equal(update.summary, 'The following models are deprecated and will be removed from the API.')
  assert.equal(update.effectiveAt, '2027-01-06')
  assert.equal(update.replacement, 'gpt-6-sol')
  assert.equal(update.changeType, 'deprecated')
  assert.deepEqual(extractRetirements('| Name | Value |\n| --- | --- |\n| a | b |'), [])
})

// OpenAI 停用頁 2026-11 起的格式：沒有日期標題，只有「即將停用」與「已停用」兩張總表。
const noticeTableMarkdown = (status: boolean) => `# Deprecations

## Upcoming deprecations

| Shutdown date    | Affected model                         |${status ? ' Status     |' : ''} Recommended replacement | Notice date  |
| ---------------- | -------------------------------------- |${status ? ' ---------- |' : ''} ----------------------- | ------------ |
| **Dec 11, 2026** | \`gpt-5\`, \`gpt-5-2025-08-07\`            |${status ? ' Deprecated |' : ''} \`gpt-6.1-sol\`           | Jun 11, 2026 |
| **Dec 11, 2026** | \`o3\`, \`o3-2025-04-16\`                  |${status ? ' Deprecated |' : ''} \`gpt-6.1-sol\`           | Jun 11, 2026 |
| **Jan 6, 2027**  | \`tts-1\`                                |${status ? ' Deprecated |' : ''} \`gpt-realtime-2.1-mini\` | Oct 1, 2026  |

## Feature and endpoint deprecations

| Shutdown date    | Affected feature or endpoint | Status     | Recommended replacement | Notice date  |
| ---------------- | ---------------------------- | ---------- | ----------------------- | ------------ |
| **Nov 30, 2026** | Agent Builder                | Deprecated | Agents SDK. [Migration guide](https://developers.openai.com/x) | Jun 3, 2026 |
| not a date       | ignored                      | Deprecated | none                    | sometime     |

## Past deprecations

| Shutdown date    | Affected model or feature | Listed replacement | Notice date |
| ---------------- | ------------------------- | ------------------ | ----------- |
| **Dec 3, 2022**  | \`/v1/engines\`             | [/v1/models](https://platform.openai.com/docs/api-reference/models/list) | Jun 3, 2022 |

| Name | Value |
| ---- | ----- |
| a    | b     |
`

test('OpenAI deprecation tables without dated headings group into one retirement update per notice date', () => {
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'openai-deprecations')!
  const updates = parseDatedMarkdown(definition, noticeTableMarkdown(true))
  assert.deepEqual(updates.map(update => update.publishedAt), ['2026-10-01', '2026-06-11', '2026-06-03', '2022-06-03'])
  const june = updates[1]
  assert.equal(june.title, 'Deprecated: gpt-5, gpt-5-2025-08-07 · o3, o3-2025-04-16')
  assert.equal(june.changeType, 'deprecated')
  assert.equal(june.summary, '')
  assert.equal(june.effectiveAt, '2026-12-11')
  assert.equal(june.replacement, 'gpt-6.1-sol')
  assert.deepEqual(june.retirements, [
    { model: 'gpt-5, gpt-5-2025-08-07', date: '2026-12-11', replacement: 'gpt-6.1-sol' },
    { model: 'o3, o3-2025-04-16', date: '2026-12-11', replacement: 'gpt-6.1-sol' },
  ])
  assert.deepEqual(updates[2].retirements, [{ model: 'Agent Builder', date: '2026-11-30', replacement: 'Agents SDK. Migration guide' }])
  assert.deepEqual(updates[3].retirements, [{ model: '/v1/engines', date: '2022-12-03', replacement: '/v1/models' }])
  // 欄寬或狀態欄改變（例如從「即將停用」移到「已停用」表）時識別碼不變，不會重複通知。
  assert.deepEqual(
    parseDatedMarkdown(definition, noticeTableMarkdown(false)).map(update => update.id),
    updates.map(update => update.id),
  )
})

test('dated headings still take precedence over notice tables, and unrelated tables yield nothing', () => {
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'openai-deprecations')!
  const [update] = parseDatedMarkdown(definition, `${deprecationMarkdown}\n${noticeTableMarkdown(true)}`)
  assert.equal(update.publishedAt, '2026-10-01')
  assert.equal(update.title, 'GPT-5.3-Codex and TTS')
  assert.deepEqual(parseDatedMarkdown(definition, '# Deprecations\n\n| Name | Value |\n| --- | --- |\n| a | b |\n'), [])
})

test('retirement status counts down to the nearest upcoming shutdown and reports past ones', () => {
  const source = ['formatDate', 'daysUntil', 'retirementStatus'].map(panelFunctionSource).join('\n')
  const retirementStatus = runInNewContext(`(() => { const DAY_MS = 86400000\n${source}\nreturn retirementStatus })()`, { Intl, Date }) as (rows: unknown[]) => { text: string, tone: string }
  const iso = (offset: number) => { const date = new Date(); date.setDate(date.getDate() + offset); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}` }
  assert.match(retirementStatus([{ date: iso(10) }]).text, /^10 天後停用 · /)
  assert.equal(retirementStatus([{ date: iso(10) }]).tone, 'critical')
  assert.equal(retirementStatus([{ date: iso(60) }]).tone, 'warn')
  assert.match(retirementStatus([{ date: iso(200) }, { date: iso(-5) }]).text, /^最早 200 天後停用/)
  assert.match(retirementStatus([{ date: iso(-5) }]).text, /^已於 .* 停用$/)
  assert.equal(retirementStatus([{ date: null }]).text, '停用日期未定')
})

test('several new Claude Platform items on one date send one notification', () => {
  const item = (id: string, publishedAt: string) => ({ id, sourceId: 'anthropic-platform', publishedAt, changeType: 'added', title: id })
  const entries = notificationEntries([item('a', '2026-10-29'), item('b', '2026-10-29'), item('c', '2026-10-28')], [])
  assert.equal(JSON.stringify(entries.map((entry: any) => entry.kind === 'day' ? `day:${entry.updates.length}` : `update:${entry.update.id}`)), '["day:2","update:c"]')
})

test('@thsottiaux parser keeps today roots and chained self replies in one safe data model', () => {
  const rootId = '2113162277688070445'
  const replyId = '2113162413008884099'
  const roots = parseXProfile(profileHtml([
    profilePost(rootId, '2026-10-28T07:00:00Z', 'Root public post.'),
  ]), { now: new Date(FIXED_NOW), timeZone: 'UTC' })
  const replies = parseXSelfReplies(conversationHtml(rootId, [
    conversationTweet({ id: replyId, timestamp: '2026-10-28T07:01:00Z', text: 'First self reply.', replyToId: rootId }),
    conversationTweet({ id: '2113162537093267968', timestamp: '2026-10-28T07:02:00Z', text: 'Second-level reply.', replyToId: replyId }),
  ]), { rootId, now: new Date(FIXED_NOW), timeZone: 'UTC' })
  assert.equal(roots[0].postKind, 'root')
  assert.deepEqual(replies.map(update => update.replyToId).sort(), [`x-${replyId}`, `x-${rootId}`].sort())
})

test('Codex Resets parser validates the status, observed ids, source URL and schedule', () => {
  const observed = parseCodexResetsStatus(codexResetPayload({
    id: 'observed-2115330127886463244',
    sourceUrl: 'https://example.com/announcement',
    scheduledReset: { scheduled_at: '2026-10-28T09:30:00.000Z' },
    text: 'x'.repeat(320),
  }), FIXED_NOW)
  assert.deepEqual(observed, {
    latestReset: {
      id: 'observed-2115330127886463244', resetType: 'regular', announcedAt: '2026-10-28T06:29:38.000Z', text: 'x'.repeat(280),
    },
    scheduledReset: { at: '2026-10-28T09:30:00.000Z' },
    stats: { total: 69, lastResetAt: '2026-10-28T06:29:38.000Z' },
  })

  const official = parseCodexResetsStatus(codexResetPayload({ scheduledReset: { at: '2026-10-28T07:59:00.000Z' } }), FIXED_NOW)
  assert.equal(official?.latestReset.sourceUrl, 'https://x.com/thsottiaux/status/2115330127886463244')
  assert.deepEqual(official?.scheduledReset, { at: '2026-10-28T07:59:00.000Z' })
  assert.equal(parseCodexResetsStatus(codexResetPayload({ scheduledReset: { at: 'tomorrow' } }), FIXED_NOW)?.scheduledReset, null)
  assert.equal(parseCodexResetsStatus('{invalid', FIXED_NOW), null)
  for (const invalid of [
    codexResetPayload({ announcedAt: 'tomorrow' }),
    codexResetPayload({ lastResetAt: '2026-02-31T00:00:00.000Z' }),
    codexResetPayload({ id: 'observed-not-a-number' }),
    codexResetPayload({ resetType: 'regular_2' }),
    codexResetPayload({ sourceType: 'third_party' }),
  ]) assert.equal(parseCodexResetsStatus(invalid, FIXED_NOW), null)
})

test('runtime establishes a quiet baseline and notifies only later new updates', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()

  assert.equal(fixture.notifications.length, 0)
  assert.equal(fixture.getScheduled()?.seconds, 300)
  assert.equal(runtime.getState().sources.length, SOURCE_DEFINITIONS.length)
  assert.equal(runtime.getState().sources.every(source => source.status === 'ok'), true)
  assert.equal(runtime.getState().baselineSourceIds.length, SOURCE_DEFINITIONS.length)
  assert.equal(runtime.getState().codexReset?.latestReset.id, '2115330127886463244')

  fixture.setOpenAiBody(updatedMarkdown)
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'openai-api' })
  assert.equal(fixture.notifications.length, 1)
  assert.match(String(fixture.notifications[0]?.dedupeKey), /^update-radar-openai-/)
  assert.equal(runtime.getState().updates.some(update => update.title.includes('image input')), true)

  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'openai-api' })
  assert.equal(fixture.notifications.length, 1)
  assert.equal((fixture.storage.get('radar-state') as { schemaVersion: number }).schemaVersion, 6)
  assert.ok(fixture.panelMessages.some(message => message.type === 'radar:state'))
})

test('source validators persist after a successful parse and are sent on the next fetch', async () => {
  const fixture = createApiFixture()
  const url = 'https://developers.openai.com/api/docs/changelog.md'
  fixture.setResponseHeaders(url, { etag: '"openai-v1"', 'last-modified': 'Wed, 28 Oct 2026 07:00:00 GMT' })
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()

  const source = runtime.getState().sources.find(item => item.id === 'openai-api') as any
  assert.deepEqual(source.validators, { etag: '"openai-v1"', lastModified: 'Wed, 28 Oct 2026 07:00:00 GMT' })
  const calls = fixture.fetchCalls.filter(call => call.url === url)
  assert.equal(calls[0]?.headers['if-none-match'], undefined)
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'openai-api' })
  const nextCall = fixture.fetchCalls.filter(call => call.url === url).at(-1)
  assert.equal(nextCall?.headers['if-none-match'], '"openai-v1"')
  assert.equal(nextCall?.headers['if-modified-since'], 'Wed, 28 Oct 2026 07:00:00 GMT')
})

test('304 reuses source data and marks it successful without sending notifications', async () => {
  const fixture = createApiFixture()
  const url = 'https://developers.openai.com/api/docs/changelog.md'
  fixture.setResponseHeaders(url, { etag: '"openai-v1"' })
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  const cached = runtime.getState().updates.filter(update => update.sourceId === 'openai-api')
  fixture.setNow('2026-10-28T08:02:00Z')
  fixture.setResponse(url, { status: 304 })
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'openai-api' })

  const source = runtime.getState().sources.find(item => item.id === 'openai-api') as any
  assert.deepEqual(runtime.getState().updates.filter(update => update.sourceId === 'openai-api'), cached)
  assert.equal(source.status, 'ok')
  assert.equal(source.failures, 0)
  assert.equal(source.fetchedAt, '2026-10-28T08:02:00.000Z')
  assert.equal(source.nextAttemptAt, '2026-10-28T09:02:00.000Z')
  assert.deepEqual(source.validators, { etag: '"openai-v1"' })
  assert.equal(fixture.notifications.length, 0)
})

test('Codex Resets 304 retains the reset and does not repeat its notification', async () => {
  const fixture = createApiFixture()
  const url = 'https://codex-resets.com/api/v1/status'
  fixture.setResponseHeaders(url, { etag: '"codex-v1"' })
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  fixture.setCodexStatus(codexResetPayload({
    id: '2115330127886463245', announcedAt: '2026-10-28T08:01:00.000Z', lastResetAt: '2026-10-28T08:01:00.000Z',
  }))
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'codex-resets' })
  assert.equal(fixture.notifications.length, 1)
  const cached = structuredClone(runtime.getState().codexReset)

  fixture.setNow('2026-10-28T08:02:00Z')
  fixture.setResponse(url, { status: 304 })
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'codex-resets' })

  const source = runtime.getState().sources.find(item => item.id === 'codex-resets') as any
  assert.deepEqual(runtime.getState().codexReset, cached)
  assert.equal(source.status, 'ok')
  assert.equal(source.failures, 0)
  assert.equal(source.fetchedAt, '2026-10-28T08:02:00.000Z')
  assert.deepEqual(source.validators, { etag: '"codex-v1"' })
  assert.equal(fixture.notifications.length, 1)
})

test('the worker checks GitHub source links with the same rule as the panel', async () => {
  const first = createApiFixture()
  const seed = createUpdateRadarRuntime(first.api, { now: first.now })
  await seed.start()
  const sample = (seed.getState().updates as Array<Record<string, unknown>>).find(update => update.sourceId === 'claude-code')
  assert.ok(sample)
  const fixture = createApiFixture()
  fixture.storage.set('radar-state', {
    schemaVersion: 4,
    sources: [],
    updates: [
      { ...sample, id: 'release-other', sourceUrl: 'https://github.com/anthropics/claude-code/releases-other' },
      { ...sample, id: 'release-page', sourceUrl: 'https://github.com/anthropics/claude-code/releases' },
      { ...sample, id: 'release-tag', sourceUrl: 'https://github.com/anthropics/claude-code/releases/tag/v9.9.9' },
    ],
    codexReset: null, knownIds: [], baselineSourceIds: [], lastCheckedAt: null, lastSuccessAt: null,
  })
  // Claude Code 讀取失敗時保留存檔裡的項目，才看得到啟動時的檢查結果。
  for (const url of first.fetchCalls.map(call => call.url).filter(url => url.startsWith('https://api.github.com/repos/anthropics/'))) fixture.failures.add(url)
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  const ids = (runtime.getState().updates as Array<{ id: string }>).map(update => update.id)
  assert.equal(ids.includes('release-other'), false, 'a path that only shares the prefix is rejected')
  assert.equal(ids.includes('release-page'), true)
  assert.equal(ids.includes('release-tag'), true)
  assert.equal(isGithubReleasePath('anthropics/claude-code', '/anthropics/claude-code/releases-other'), false)
})

test('validators are not sent when a source has no cached data', async () => {
  const fixture = createApiFixture()
  fixture.storage.set('radar-state', {
    schemaVersion: 4,
    sources: [
      { id: 'openai-api', validators: { etag: '"orphan-openai"' } },
      { id: 'x-thsottiaux', validators: { etag: '"orphan-x"' } },
      { id: 'codex-resets', validators: { etag: '"orphan-codex"' } },
    ],
    updates: [], codexReset: null, knownIds: [], baselineSourceIds: [], lastCheckedAt: null, lastSuccessAt: null,
  })
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()

  for (const url of [
    'https://developers.openai.com/api/docs/changelog.md',
    'https://x.com/thsottiaux',
    'https://codex-resets.com/api/v1/status',
  ]) {
    const call = fixture.fetchCalls.find(item => item.url === url)
    assert.equal(call?.headers['if-none-match'], undefined, url)
    assert.equal(call?.headers['if-modified-since'], undefined, url)
  }
  assert.equal(runtime.getState().schemaVersion, 6)
})

test('304 without cached data clears validators and retries as a full fetch', async () => {
  const fixture = createApiFixture()
  const url = 'https://developers.openai.com/api/docs/changelog.md'
  fixture.storage.set('radar-state', {
    schemaVersion: 4,
    sources: [{ id: 'openai-api', validators: { etag: '"orphan-openai"' } }],
    updates: [], codexReset: null, knownIds: [], baselineSourceIds: [], lastCheckedAt: null, lastSuccessAt: null,
  })
  fixture.setResponse(url, { status: 304 })
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  const firstSource = runtime.getState().sources.find(item => item.id === 'openai-api') as any
  assert.equal(firstSource.status, 'error')
  assert.equal(firstSource.error, 'source_cache_missing')
  assert.equal(firstSource.validators, undefined)
  assert.equal(fixture.fetchCalls.find(call => call.url === url)?.headers['if-none-match'], undefined)

  fixture.setResponse(url, { status: 200, body: baselineMarkdown })
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'openai-api' })
  const nextCall = fixture.fetchCalls.filter(call => call.url === url).at(-1)
  assert.equal(nextCall?.headers['if-none-match'], undefined)
  assert.equal(runtime.getState().sources.find(item => item.id === 'openai-api')?.status, 'ok')
})

test('invalid response and stored validators are discarded before storage and requests', async () => {
  const fixture = createApiFixture()
  const url = 'https://developers.openai.com/api/docs/changelog.md'
  fixture.setResponseHeaders(url, {
    etag: `"${'a'.repeat(257)}"`,
    'last-modified': 'Wed, 28 Oct 2026 07:00:00 GMT\u0001',
  })
  const firstRuntime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await firstRuntime.start()
  const stored = fixture.storage.get('radar-state') as any
  const openAiSource = stored.sources.find((source: any) => source.id === 'openai-api')
  assert.equal(openAiSource.validators, undefined)

  fixture.storage.set('radar-state', {
    ...stored,
    sources: stored.sources.map((source: any) => source.id === 'openai-api'
      ? { ...source, validators: { etag: `"${'b'.repeat(257)}"`, lastModified: 'bad\u0001date' } }
      : source),
  })
  const secondRuntime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await secondRuntime.start()
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'openai-api' })
  const calls = fixture.fetchCalls.filter(call => call.url === url)
  const nextCall = calls.at(-1)
  assert.equal(nextCall?.headers['if-none-match'], undefined)
  assert.equal(nextCall?.headers['if-modified-since'], undefined)
  assert.equal((fixture.storage.get('radar-state') as any).sources.find((source: any) => source.id === 'openai-api').validators, undefined)
})

test('Retry-After seconds and HTTP dates are parsed and clamped to one minute through six hours', async () => {
  const cases = [
    { status: 429, header: '120', expected: '2026-10-28T08:02:00.000Z' },
    { status: 503, header: new Date(FIXED_NOW + 120_000).toUTCString(), expected: '2026-10-28T08:02:00.000Z' },
    { status: 429, header: '1', expected: '2026-10-28T08:01:00.000Z' },
    { status: 503, header: '999999', expected: '2026-10-28T14:00:00.000Z' },
    { status: 429, header: '9'.repeat(256), expected: '2026-10-28T14:00:00.000Z' },
    { status: 429, header: new Date(FIXED_NOW - 120_000).toUTCString(), expected: '2026-10-28T08:01:00.000Z' },
    { status: 503, header: new Date(FIXED_NOW + 8 * 60 * 60 * 1000).toUTCString(), expected: '2026-10-28T14:00:00.000Z' },
  ]
  const url = 'https://developers.openai.com/api/docs/changelog.md'
  for (const { status, header, expected } of cases) {
    const fixture = createApiFixture()
    const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
    await runtime.start()
    fixture.setResponse(url, { status, headers: { 'retry-after': header }, body: 'try later' })
    await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'openai-api' })
    const source = runtime.getState().sources.find(item => item.id === 'openai-api') as any
    assert.equal(source.error, 'source_rate_limited')
    assert.equal(source.nextAttemptAt, expected)
  }
})

test('invalid Retry-After uses the existing retry backoff', async () => {
  const fixture = createApiFixture()
  const url = 'https://developers.openai.com/api/docs/changelog.md'
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  fixture.setResponse(url, { status: 429, headers: { 'retry-after': 'tomorrow' }, body: 'try later' })
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'openai-api' })
  const source = runtime.getState().sources.find(item => item.id === 'openai-api') as any
  assert.equal(source.error, 'source_rate_limited')
  assert.equal(source.nextAttemptAt, '2026-10-28T08:05:00.000Z')
})

const X_LOGIN_WALL_HTML = '<!doctype html><html><head><title>X</title></head><body><noscript><h1>JavaScript is not available.</h1>'
  + '<p>We’ve detected that JavaScript is disabled in this browser.</p></noscript></body></html>'

test('X profile login wall is reported as x_login_required, other pages without the account stay x_profile_invalid', () => {
  assert.throws(() => parseXProfile(X_LOGIN_WALL_HTML, { now: FIXED_NOW }), /^Error: x_login_required$/)
  assert.throws(() => parseXProfile('<html><body>Something went wrong.</body></html>', { now: FIXED_NOW }), /^Error: x_profile_invalid$/)
})

test('X login wall marks the source and waits six hours before the next automatic retry', async () => {
  const fixture = createApiFixture()
  fixture.setXProfileBody(X_LOGIN_WALL_HTML)
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  const source = runtime.getState().sources.find(item => item.id === 'x-thsottiaux')
  assert.equal(source?.status, 'error')
  assert.equal((source as { error?: string } | undefined)?.error, 'x_login_required')
  assert.equal(source?.nextAttemptAt, '2026-10-28T14:00:00.000Z')
  const codex = runtime.getState().sources.find(item => item.id === 'codex-resets')
  assert.equal(codex?.status, 'ok')
})

test('panel explains the X login wall in the source row and the @thsottiaux today row', () => {
  const loginRequired = panelFunctionSource('isXLoginRequired')
  assert.match(loginRequired, /source\.error === 'x_login_required'/)
  const sources = panelFunctionSource('renderSources')
  assert.match(sources, /isXLoginRequired\(source\)\s*\?\s*`X 目前要登入才能讀取，Codex 重設改看 codex-resets\.com/)
  assert.match(sources, /isXLoginRequired\(source\) \? '需要登入'/)
  assert.match(panelFunctionSource('renderOverview'), /isXLoginRequired\(\)\s*\?\s*`\$\{xProfileLabel\(\)\} · X 目前要登入才能讀取/)
})

test('X profile 304 reuses today posts and conversation requests never carry validators', async () => {
  const fixture = createApiFixture()
  const profileUrl = 'https://x.com/thsottiaux'
  const postId = '2115330127886463246'
  fixture.setXProfileBody(profileHtml([profilePost(postId, '2026-10-28T07:30:00Z', 'Today post.')]))
  fixture.setResponseHeaders(profileUrl, { etag: '"x-profile-v1"', 'last-modified': 'Wed, 28 Oct 2026 07:00:00 GMT' })
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()

  const conversationUrl = `https://x.com/thsottiaux/status/${postId}`
  const conversationCall = fixture.fetchCalls.find(call => call.url === conversationUrl)
  assert.equal(conversationCall?.headers['if-none-match'], undefined)
  assert.equal(conversationCall?.headers['if-modified-since'], undefined)
  fixture.setNow('2026-10-28T08:01:00Z')
  fixture.setResponse(profileUrl, { status: 304 })
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'x-thsottiaux' })

  const profileCalls = fixture.fetchCalls.filter(call => call.url === profileUrl)
  assert.equal(profileCalls.at(-1)?.headers['if-none-match'], '"x-profile-v1"')
  assert.equal(profileCalls.at(-1)?.headers['if-modified-since'], 'Wed, 28 Oct 2026 07:00:00 GMT')
  assert.equal(fixture.fetchCalls.filter(call => call.url === conversationUrl).length, 1)
  assert.equal(runtime.getState().updates.some(update => update.id === `x-${postId}`), true)
  const source = runtime.getState().sources.find(item => item.id === 'x-thsottiaux') as any
  assert.equal(source.status, 'ok')
  assert.equal(source.failures, 0)
  assert.equal(fixture.notifications.length, 0)
})

test('legacy tibo-x and x-ajambrosino state is discarded and the @thsottiaux source establishes a quiet baseline', async () => {
  const fixture = createApiFixture()
  const previousPostId = '2113000000000000001'
  const newPostId = '2114000000000000001'
  fixture.storage.set('radar-state', {
    schemaVersion: 4,
    sources: [
      { id: 'openai-api', status: 'ok', itemCount: 0 },
      { id: 'tibo-x', status: 'ok', itemCount: 1 },
      { id: 'x-ajambrosino', status: 'ok', itemCount: 1 },
    ],
    updates: [{
      id: `x-${previousPostId}`, sourceId: 'x-ajambrosino', provider: 'x', product: 'social',
      category: 'developer-tool', changeType: 'added', title: 'Old profile post', summary: 'Legacy cached item.',
      publishedAt: '2026-10-28', publishedAtTime: '2026-10-28T06:00:00.000Z',
      sourceUrl: `https://x.com/ajambrosino/status/${previousPostId}`, postKind: 'root',
    }],
    knownIds: [`x-${previousPostId}`, 'openai-existing-id'],
    baselineSourceIds: ['tibo-x', 'x-ajambrosino'],
    lastCheckedAt: null,
    lastSuccessAt: null,
  })
  fixture.setXProfileBody(profileHtml([profilePost(newPostId, '2026-10-28T07:00:00Z', 'New source baseline.')]))
  const releaseFetches = fixture.pauseFetches()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  const startup = runtime.start()
  await new Promise<void>(resolve => setImmediate(resolve))

  const posted = fixture.panelMessages.find(message => message.type === 'radar:state')?.state as { schemaVersion: number }
  assert.equal(posted.schemaVersion, 6)
  assert.equal(Object.hasOwn(posted, 'knownIds'), false, 'the panel does not need notification ids')
  const normalized = runtime.getState() as any
  assert.equal(normalized.updates.some((update: any) => update.sourceId === 'x-ajambrosino'), false)
  assert.equal(normalized.knownIds.includes(`x-${previousPostId}`), false)
  assert.equal(normalized.knownIds.includes('openai-existing-id'), true)
  assert.equal(normalized.baselineSourceIds.includes('tibo-x'), false)
  assert.equal(normalized.sources.some((source: any) => source.id === 'tibo-x'), false)
  assert.equal(normalized.sources.some((source: any) => source.id === 'x-ajambrosino'), false)
  assert.equal(normalized.baselineSourceIds.includes('x-ajambrosino'), false)
  assert.equal(normalized.sources.some((source: any) => source.id === 'x-thsottiaux'), true)

  releaseFetches()
  await startup
  assert.equal(runtime.getState().updates.some(update => update.id === `x-${newPostId}`), true)
  assert.equal(runtime.getState().baselineSourceIds.includes('x-thsottiaux'), true)
  assert.equal(runtime.getState().knownIds.includes(`x-${previousPostId}`), false)
  assert.equal(fixture.notifications.length, 0)
})

test('a first Codex Resets status is a quiet baseline', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  assert.equal(fixture.notifications.length, 0)
  assert.equal(runtime.getState().codexReset?.latestReset.id, '2115330127886463244')
  assert.equal(runtime.getState().lastNotifiedCodexReset, null)
})

test('a new Codex reset notifies separately from a merged update burst and persists its notification', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  assert.equal(fixture.notifications.length, 0)

  fixture.setOpenAiBody(bulkUpdatedMarkdown)
  fixture.setCodexStatus(codexResetPayload({
    id: '2115330127886463245', announcedAt: '2026-10-28T08:01:00.000Z', lastResetAt: '2026-10-28T08:01:00.000Z',
  }))
  await fixture.getPanelHandler()?.({ type: 'radar:refresh' })

  assert.equal(fixture.notifications.length, 2)
  const resetNotification = fixture.notifications.find(item => item.title === 'Codex 用量已重設')
  assert.ok(resetNotification)
  assert.match(String(resetNotification?.body), /定期重設.*2026/)
  assert.equal(resetNotification?.link, 'https://x.com/thsottiaux/status/2115330127886463245')
  assert.equal(resetNotification?.dedupeKey, 'codex-reset-2115330127886463245')
  assert.ok(fixture.notifications.some(item => item.title === 'AI 更新雷達有 4 則新內容'))
  assert.deepEqual(runtime.getState().lastNotifiedCodexReset, { id: '2115330127886463245', announcedAt: '2026-10-28T08:01:00.000Z' })
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'codex-resets' })
  assert.equal(fixture.notifications.length, 2)
})

test('observed to official Codex reset within twelve hours is not notified twice', async () => {
  const fixture = createApiFixture()
  fixture.setCodexStatus(codexResetPayload({ id: 'observed-2115330127886463244', announcedAt: '2026-10-28T06:00:00.000Z' }))
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  fixture.setCodexStatus(codexResetPayload({ id: '2115330127886463244', announcedAt: '2026-10-28T17:59:00.000Z' }))
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'codex-resets' })
  assert.equal(fixture.notifications.length, 0)
  assert.equal(runtime.getState().codexReset?.latestReset.id, '2115330127886463244')
})

test('observed to official Codex reset after twelve hours sends a notification', async () => {
  const fixture = createApiFixture()
  fixture.setCodexStatus(codexResetPayload({ id: 'observed-2115330127886463244', announcedAt: '2026-10-28T05:00:00.000Z' }))
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  fixture.setCodexStatus(codexResetPayload({ id: '2115330127886463244', announcedAt: '2026-10-28T17:01:00.000Z' }))
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'codex-resets' })
  assert.equal(fixture.notifications.length, 1)
  assert.equal(fixture.notifications[0]?.title, 'Codex 用量已重設')
})

test('a new official Codex reset id is notified', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  fixture.setCodexStatus(codexResetPayload({ id: '2115330127886463245', announcedAt: '2026-10-28T08:10:00.000Z' }))
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'codex-resets' })
  assert.equal(fixture.notifications.length, 1)
  assert.equal(fixture.notifications[0]?.title, 'Codex 用量已重設')
})

test('schema version five quota snapshot fields are safely ignored during migration', async () => {
  const fixture = createApiFixture()
  fixture.storage.set('radar-state', {
    schemaVersion: 5, sources: [], updates: [], knownIds: [], baselineSourceIds: [],
    quotaSnapshot: { updatedAt: 'not-a-time', providers: [{ id: 'codex', account: 'drop' }] },
    notifiedQuotaResetKeys: ['old-quota-key'], lastCheckedAt: null, lastSuccessAt: null,
  })
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  assert.equal(runtime.getState().schemaVersion, 6)
  assert.equal(runtime.getState().sources.length, SOURCE_DEFINITIONS.length)
  assert.equal('quotaSnapshot' in runtime.getState(), false)
  assert.equal('notifiedQuotaResetKeys' in runtime.getState(), false)
  assert.equal(runtime.getState().codexReset?.latestReset.id, '2115330127886463244')
  assert.equal(fixture.notifications.length, 0)
})

test('Codex Resets failure preserves the last valid cache and retries on backoff', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  const cached = structuredClone(runtime.getState().codexReset)
  fixture.failures.add('https://codex-resets.com/api/v1/status')
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'codex-resets' })
  assert.deepEqual(runtime.getState().codexReset, cached)
  const source = runtime.getState().sources.find(item => item.id === 'codex-resets')!
  assert.equal(source.status, 'stale')
  assert.equal(source.nextAttemptAt, '2026-10-28T08:05:00.000Z')
  assert.ok(fixture.logs.some(values => String(values[0]).includes('codex-resets')))
})

test('a failed source retains cache and schedules bounded automatic retry', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  const url = 'https://platform.claude.com/docs/en/release-notes/overview.md'
  const previousCount = runtime.getState().updates.filter(update => update.sourceId === 'anthropic-platform').length
  fixture.failures.add(url)
  fixture.setNow('2026-10-28T08:10:00Z')
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'anthropic-platform' })

  const source = runtime.getState().sources.find(item => item.id === 'anthropic-platform')!
  assert.equal(source.status, 'stale')
  assert.equal(source.itemCount, previousCount)
  assert.equal(source.failures, 1)
  assert.equal(source.nextAttemptAt, '2026-10-28T08:15:00.000Z')
  assert.ok(fixture.logs.some(values => String(values[0]).includes('anthropic-platform')))
})

test('a burst of updates is combined into one bounded pet notification', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  fixture.setOpenAiBody(bulkUpdatedMarkdown)
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'openai-api' })

  assert.equal(fixture.notifications.length, 1)
  assert.equal(fixture.notifications[0]?.title, 'AI 更新雷達有 4 則新內容')
  assert.match(String(fixture.notifications[0]?.dedupeKey), /^update-radar-batch-/)
})

test('default activation starts the five-minute due-source heartbeat', async () => {
  const fixture = createApiFixture()
  await plugin.activate(fixture.api)
  assert.equal(fixture.getScheduled()?.seconds, 300)
  assert.equal(fixture.notifications.length, 0)
})

test('expanded official updates hide the preview and show only summary text after the title', () => {
  const source = ['collapsedWhitespace', 'textAfterTitle', 'officialHeadline', 'officialBodyText'].map(panelFunctionSource).join('\n')
  const helpers = runInNewContext(`(() => { ${source}\nreturn { officialHeadline, officialBodyText } })()`) as {
    officialHeadline: (update: unknown) => { headline: string; previewText: string },
    officialBodyText: (title: string, summary: string) => string,
  }
  const fullTitle = "We've deprecated fast mode for Claude Opus 4.8"
  const summary = `${fullTitle}. Fast mode is no longer available.`
  const expandedHeadline = helpers.officialHeadline({ title: `${fullTitle}…`, summary }).headline
  assert.equal(helpers.officialBodyText(expandedHeadline, summary), '', 'a title-prefix summary is not repeated as a full paragraph')
  assert.equal(helpers.officialBodyText(fullTitle, summary), 'Fast mode is no longer available.')

  const renderSource = panelFunctionSource('renderOfficialUpdate')
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.match(renderSource, /article\.classList\.toggle\('is-expanded', expanded\)/)
  assert.match(renderSource, /officialBodyText\(headline, update\.summary\)/)
  assert.match(styles, /\.official-record\.is-expanded \.official-preview \{ display: none; \}/)
  assert.match(styles, /\.official-record\.is-expanded \.update-card-title \{[^}]*-webkit-line-clamp: unset/)
})

test('official quick-read switches to label-value rows below 360px without splitting words', () => {
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.match(styles, /container-name: official-update-card; container-type: inline-size;/)
  assert.match(styles, /@container official-update-card \(max-width: 360px\)/)
  assert.match(styles, /\.insight-item \{ display: grid; grid-template-columns: max-content minmax\(0, 1fr\)/)
  assert.match(styles, /\.insight-label::after \{ content: '：'; \}/)
  assert.match(styles, /\.insight-value \{[^}]*overflow-wrap: normal; word-break: keep-all;/)
})

test('official update type labels share the expanded change label for deprecated and removed records', () => {
  const labelSource = panelFunctionSource('updateChangeLabel')
  const updateChangeLabel = runInNewContext(`(() => { ${labelSource}\nreturn updateChangeLabel })()`, {
    labels: { changeType: { deprecated: '棄用', removed: '移除' }, category: { 'new-model': '新模型' } },
  }) as (update: unknown) => string
  assert.equal(updateChangeLabel({ changeType: 'deprecated', category: 'new-model' }), '棄用')
  assert.equal(updateChangeLabel({ changeType: 'removed', category: 'new-model' }), '移除')
  assert.match(panelFunctionSource('renderOfficialUpdate'), /'update-type-chip', updateChangeLabel\(update\)/)
  assert.match(panelFunctionSource('appendQuickRead'), /appendInsight\(section, '變更', updateChangeLabel\(update\)\)/)
})

test('updates density keeps accessible heading, co-locates counts, and preserves 36px actions', () => {
  const markup = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8')
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  assert.match(markup, /<h2 class="feed-heading visually-hidden">[\s\S]*?更新動態[\s\S]*?<\/h2>/)
  assert.match(markup, /id="result-status" class="result-status visually-hidden" aria-live="polite"/)
  assert.match(panelFunctionSource('renderUpdates'), /heatMeta\.textContent = \[selectedDay, elements\.resultStatus\.textContent\]/)
  assert.match(styles, /\.heat-disclosure-button \{ min-height: 36px;/)
  assert.match(styles, /\.result-status\.visually-hidden \{[\s\S]*?height: 20px;[\s\S]*?line-height: 20px;/)
  assert.match(panelFunctionSource('renderXPost'), /bubble\.append\(preview\)[\s\S]*?const sourceActions = appendText\(bubble, 'div', 'message-source-actions', ''\)[\s\S]*?appendSourceAction\(sourceActions, update, \{ inline: true \}\)/)
  assert.match(styles, /\.message-meta \.source-button \{ min-height: 36px;/)
  assert.match(styles, /\.card-disclosure \{ margin-top: 4px; border-top: 0; \}/)
  assert.match(styles, /\.card-disclosure-button \{ min-height: 36px;/)
  assert.match(panelFunctionSource('renderOfficialUpdate'), /heading\.append\(disclosure\.root\)/)
  assert.match(styles, /\.official-headline-row > \.card-disclosure \{ display: contents; \}/)
})

const DEPRECATIONS_URL = 'https://developers.openai.com/api/docs/deprecations.md'
type NoticeRow = [shutdown: string, model: string, replacement: string, notice: string]
const noticeTables = (upcoming: NoticeRow[], past: NoticeRow[]) => [
  '# Deprecations',
  '',
  '## Upcoming deprecations',
  '',
  '| Shutdown date | Affected model | Status | Recommended replacement | Notice date |',
  '| --- | --- | --- | --- | --- |',
  ...upcoming.map(([shutdown, model, replacement, notice]) => `| **${shutdown}** | \`${model}\` | Deprecated | \`${replacement}\` | ${notice} |`),
  '',
  '## Past deprecations',
  '',
  '| Shutdown date | Affected model or feature | Listed replacement | Notice date |',
  '| --- | --- | --- | --- |',
  ...past.map(([shutdown, model, replacement, notice]) => `| **${shutdown}** | \`${model}\` | \`${replacement}\` | ${notice} |`),
  '',
].join('\n')

test('a notice keeps its id when some of its rows move from the upcoming table to the past table', () => {
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'openai-deprecations')!
  const first: NoticeRow = ['Oct 23, 2026', 'zz-model', 'gpt-6-sol', 'Apr 22, 2026']
  const second: NoticeRow = ['Oct 23, 2026', 'aa-model', 'gpt-6-luna', 'Apr 22, 2026']
  const before = parseDatedMarkdown(definition, noticeTables([first, second], []))
  const after = parseDatedMarkdown(definition, noticeTables([second], [first]))
  const reordered = parseDatedMarkdown(definition, noticeTables([], [second, first]))
  assert.equal(before.length, 1)
  assert.equal(after[0].id, before[0].id)
  assert.equal(reordered[0].id, before[0].id)
  assert.equal(before[0].title, 'Deprecated: aa-model · zz-model')
  assert.deepEqual(after[0].retirements, before[0].retirements)
})

test('large notices keep every retirement row up to the shared bound, including after a storage reload', async () => {
  const rows = (count: number) => Array.from({ length: count }, (_, index): NoticeRow => (
    ['Jan 4, 2027', `legacy-model-${String(index).padStart(2, '0')}`, 'gpt-6-sol', 'Jul 6, 2026']
  ))
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'openai-deprecations')!
  assert.equal(MAX_RETIREMENTS, 64)
  assert.equal(parseDatedMarkdown(definition, noticeTables(rows(80), []))[0].retirements.length, MAX_RETIREMENTS)

  const fixture = createApiFixture()
  fixture.setResponse(DEPRECATIONS_URL, { status: 200, body: noticeTables(rows(34), []) })
  await createUpdateRadarRuntime(fixture.api, { now: fixture.now }).start()

  // 停用再啟用：新的執行個體從儲存讀回狀態；來源暫時失敗，只能靠儲存的資料。
  fixture.setResponse(DEPRECATIONS_URL, { status: 500, body: '' })
  const reloaded = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await reloaded.start()
  const stored = reloaded.getState().updates.find(update => update.sourceId === 'openai-deprecations')
  assert.equal(stored?.retirements?.length, 34)
})

test('deprecation notices notify once with a priority the App accepts, and table moves do not renotify', async () => {
  const fixture = createApiFixture()
  const existing: NoticeRow = ['Dec 11, 2026', 'gpt-5', 'gpt-6.1-sol', 'Jun 11, 2026']
  const added: NoticeRow = ['Feb 1, 2027', 'gpt-5.5-cyber-preview', 'gpt-6-sol', 'Nov 5, 2026']
  fixture.setResponse(DEPRECATIONS_URL, { status: 200, body: noticeTables([existing], []) })
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  assert.equal(fixture.notifications.length, 0)

  fixture.setResponse(DEPRECATIONS_URL, { status: 200, body: noticeTables([existing, added], []) })
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'openai-deprecations' })
  assert.equal(fixture.notifications.length, 1)
  assert.equal(fixture.notifications[0]?.priority, 'normal')
  assert.equal(fixture.notifications[0]?.title, 'OpenAI Deprecations 有新更新')

  fixture.setResponse(DEPRECATIONS_URL, { status: 200, body: noticeTables([added], [existing]) })
  await fixture.getPanelHandler()?.({ type: 'radar:retry-source', sourceId: 'openai-deprecations' })
  assert.equal(fixture.notifications.length, 1)
  assert.equal(runtime.getState().sources.find(source => source.id === 'openai-deprecations')?.status, 'ok')
})

type XProfileFields = { id: string, label: string, provider: string, username?: string, url?: string, publicUrl?: string }

function xProfileDefinition(definitions: readonly unknown[]): XProfileFields {
  const found = definitions.find(source => (source as { kind?: string }).kind === 'x-public-profile')
  assert.ok(found)
  return found as XProfileFields
}

function pluginBundleFiles(root: string): string[] {
  return ['dist', 'ui'].flatMap(directory => fs.readdirSync(path.join(root, directory), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name)))
}

test('the X account is named once in the plugin bundle and everything else derives from it', () => {
  const xSource = xProfileDefinition(SOURCE_DEFINITIONS)
  const username = xSource.username ?? ''
  assert.ok(username)
  assert.equal(xSource.id, `x-${username}`)
  assert.equal(xSource.label, `@${username}`)
  assert.equal(xSource.url, `https://x.com/${username}`)
  assert.equal(xSource.publicUrl, `https://x.com/${username}`)

  const occurrences = pluginBundleFiles(pluginRoot).flatMap((file) => {
    const matches = fs.readFileSync(file, 'utf8').split('\n').filter(line => line.includes(username))
    return matches.map(line => `${path.relative(pluginRoot, file).replaceAll('\\', '/')}: ${line.trim()}`)
  })
  assert.deepEqual(occurrences, [`dist/core.js: const X_PROFILE_USERNAME = '${username}'`])
})

test('changing the X username in core.js leaves no old account in the bundle and reaches the panel state', async () => {
  const currentUsername = xProfileDefinition(SOURCE_DEFINITIONS).username ?? ''
  assert.ok(currentUsername)
  const nextUsername = 'radar_test'
  const copyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'update-radar-username-'))
  try {
    fs.cpSync(pluginRoot, copyRoot, { recursive: true })
    const corePath = path.join(copyRoot, 'dist/core.js')
    const core = fs.readFileSync(corePath, 'utf8')
    const declaration = `const X_PROFILE_USERNAME = '${currentUsername}'`
    assert.ok(core.includes(declaration))
    fs.writeFileSync(corePath, core.replace(declaration, `const X_PROFILE_USERNAME = '${nextUsername}'`))

    for (const file of pluginBundleFiles(copyRoot)) {
      assert.equal(fs.readFileSync(file, 'utf8').includes(currentUsername), false, path.relative(copyRoot, file))
    }

    const copiedCore = await import(`${pathToFileURL(corePath).href}?username=${nextUsername}`)
    const copiedSource = xProfileDefinition(copiedCore.SOURCE_DEFINITIONS)
    assert.deepEqual(
      { id: copiedSource.id, label: copiedSource.label, username: copiedSource.username, url: copiedSource.url, publicUrl: copiedSource.publicUrl },
      { id: 'x-radar_test', label: '@radar_test', username: 'radar_test', url: 'https://x.com/radar_test', publicUrl: 'https://x.com/radar_test' },
    )

    const copiedMain = await import(pathToFileURL(path.join(copyRoot, 'dist/main.js')).href)
    const fixture = createApiFixture()
    const runtime = copiedMain.createUpdateRadarRuntime(fixture.api, { now: fixture.now })
    await runtime.start()
    const panelState = fixture.panelMessages.filter(message => message.type === 'radar:state').at(-1)?.state as { sources: XProfileFields[] }
    const panelXSource = panelState.sources.find(source => source.provider === 'x')
    assert.ok(panelXSource)
    assert.equal(panelXSource.id, 'x-radar_test')
    assert.equal(panelXSource.label, '@radar_test')
    assert.equal(panelXSource.username, 'radar_test')
    assert.equal(panelState.sources.some(source => source.id === `x-${currentUsername}`), false)
  } finally {
    fs.rmSync(copyRoot, { recursive: true, force: true })
  }
})

test('the panel reads the X label and avatar from the state it receives', () => {
  const source = ['xProfileSource', 'xProfileUsername', 'xProfileLabel'].map(panelFunctionSource).join('\n')
  const helpers = (sources: unknown[]) => runInNewContext(`(() => { ${source}\nreturn { xProfileUsername, xProfileLabel } })()`, {
    currentSources: () => sources,
  }) as { xProfileUsername: () => string, xProfileLabel: () => string }

  const current = helpers([{ id: 'openai-api', provider: 'openai' }, { id: 'x-radar_test', provider: 'x', label: '@radar_test', username: 'radar_test' }])
  assert.equal(current.xProfileUsername(), 'radar_test')
  assert.equal(current.xProfileLabel(), '@radar_test')

  for (const sources of [[], [{ id: 'x-legacy', provider: 'x' }], [{ id: 'x-bad', provider: 'x', username: 'bad/user' }]]) {
    const fallback = helpers(sources)
    assert.equal(fallback.xProfileUsername(), '')
    assert.equal(fallback.xProfileLabel(), 'X')
  }
})

test('every radar source belongs to one AI group the panel can turn off', () => {
  const groupIds = new Set<string>(AI_GROUPS.map(group => group.id))
  assert.ok(groupIds.size >= 2)
  for (const definition of SOURCE_DEFINITIONS) assert.ok(groupIds.has(definition.ai), `${definition.id} has no AI group`)
})

test('plugin settings declare one show switch per AI group, all on by default', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'))
  const fields = manifest.contributes.settings.properties as Record<string, { type: string, default: unknown, title: Record<string, string> }>
  assert.deepEqual(Object.keys(fields), AI_GROUPS.map(group => group.settingKey))
  for (const group of AI_GROUPS) {
    assert.equal(fields[group.settingKey].type, 'boolean')
    assert.equal(fields[group.settingKey].default, true)
    assert.ok(fields[group.settingKey].title['zh-TW'].includes(group.label))
  }
  assert.deepEqual(aiSettingsFrom({ showOpenAi: true, showClaude: false, showGemini: true }), { disabledAi: ['anthropic'], aiSettingsAllOff: false })
  assert.deepEqual(aiSettingsFrom({ showOpenAi: false, showClaude: false, showGemini: false }), { disabledAi: [], aiSettingsAllOff: true })
  assert.deepEqual(aiSettingsFrom(null), { disabledAi: [], aiSettingsAllOff: false })
})

test('an AI turned off in plugin settings is not fetched, and turning every AI off shows them all', async () => {
  const fixture = createApiFixture()
  fixture.setSettings({ showClaude: false })
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  assert.deepEqual([...runtime.getState().disabledAi], ['anthropic'])
  assert.equal(fixture.fetchCalls.some(call => call.url.includes('platform.claude.com') || call.url.startsWith('https://api.github.com/repos/anthropics/')), false)
  const panelState = fixture.panelMessages.filter(message => message.type === 'radar:state').at(-1)?.state as { disabledAi: string[] }
  assert.deepEqual(panelState.disabledAi, ['anthropic'])
  assert.equal(Object.hasOwn(panelState, 'aiGroups'), false, 'nothing reads the AI group list, so it is not sent')
  assert.equal(Object.hasOwn(fixture.storage.get('radar-state') as object, 'aiGroups'), false)

  const handler = fixture.getPanelHandler()!
  const callsBefore = fixture.fetchCalls.length
  await handler({ type: 'radar:refresh' })
  await handler({ type: 'radar:retry-source', sourceId: 'claude-code' })
  const urls = fixture.fetchCalls.slice(callsBefore).map(call => call.url)
  assert.ok(urls.some(url => url.endsWith('/changelog.md')))
  assert.ok(urls.some(url => url.startsWith('https://api.github.com/repos/google-gemini/')))
  assert.equal(urls.some(url => url.includes('platform.claude.com') || url.startsWith('https://api.github.com/repos/anthropics/')), false)

  await fixture.changeSettings({ showOpenAi: false, showClaude: false, showGemini: false })
  const allOff = runtime.getState() as unknown as { disabledAi: string[], aiSettingsAllOff: boolean }
  assert.deepEqual([...allOff.disabledAi], [])
  assert.equal(allOff.aiSettingsAllOff, true)
  assert.equal((fixture.storage.get('radar-state') as { aiSettingsAllOff: boolean }).aiSettingsAllOff, true)
})

test('turning an AI back on in plugin settings refetches it without notifying what appeared while it was off', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  await fixture.changeSettings({ showOpenAi: false })
  assert.deepEqual([...runtime.getState().disabledAi], ['openai'])
  fixture.setOpenAiBody(updatedMarkdown)
  fixture.setCodexStatus(codexResetPayload({ id: '2115330127886463299', announcedAt: '2026-10-28T07:30:00.000Z' }))
  fixture.setNow('2026-10-28T09:00:00.000Z')
  const notificationsBefore = fixture.notifications.length
  await fixture.changeSettings({ showOpenAi: true })
  const after = runtime.getState() as unknown as {
    disabledAi: string[], updates: Array<{ title: string }>, codexReset: { latestReset: { id: string } } | null, baselineSourceIds: string[]
  }
  assert.deepEqual([...after.disabledAi], [])
  assert.equal(after.updates.some(update => update.title.includes('image input handling')), true)
  assert.equal(after.codexReset?.latestReset.id, '2115330127886463299')
  assert.equal(fixture.notifications.length, notificationsBefore)
  assert.ok(after.baselineSourceIds.includes('openai-api'))
})

test('an AI turned back on whose source answers 304 still notifies the next new release', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  const claudeCodeUrl = SOURCE_DEFINITIONS.find(source => source.id === 'claude-code')!.url
  await fixture.changeSettings({ showClaude: false, showOpenAi: false })
  fixture.setResponse(claudeCodeUrl, { status: 304 })
  fixture.setResponse('https://codex-resets.com/api/v1/status', { status: 304 })
  await fixture.changeSettings({ showClaude: true, showOpenAi: true })
  const baseline = runtime.getState().baselineSourceIds as string[]
  assert.ok(baseline.includes('claude-code'), 'an unchanged source is its own baseline')
  assert.ok(baseline.includes('codex-resets'))

  const releases = JSON.parse(githubReleases) as Array<Record<string, string>>
  fixture.setResponse(claudeCodeUrl, {
    status: 200,
    body: JSON.stringify([{
      tag_name: 'v2.1.1', published_at: '2026-10-28T07:00:00Z',
      html_url: 'https://github.com/anthropics/claude-code/releases/tag/v2.1.1', body: '- Added faster startup.',
    }, ...releases]),
  })
  fixture.setNow('2026-10-28T10:00:00.000Z')
  const notificationsBefore = fixture.notifications.length
  await fixture.getPanelHandler()!({ type: 'radar:retry-source', sourceId: 'claude-code' })
  const fresh = fixture.notifications.slice(notificationsBefore)
  assert.equal(fresh.length, 1)
  assert.match(String(fresh[0].title), /v2\.1\.1/)
})

test('two AIs turned back on during a sync are both fetched when it ends', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  await fixture.changeSettings({ showClaude: false, showGemini: false })
  const releaseFetches = fixture.pauseFetches()
  const running = fixture.getPanelHandler()!({ type: 'radar:refresh' })
  await fixture.changeSettings({ showClaude: true })
  await fixture.changeSettings({ showGemini: true })
  const callsBefore = fixture.fetchCalls.length
  releaseFetches()
  await running
  const baseline = () => runtime.getState().baselineSourceIds as string[]
  await waitFor(() => ['anthropic-platform', 'claude-code', 'gemini-api', 'gemini-cli'].every(id => baseline().includes(id)), 'both AIs to be fetched')
  const urls = fixture.fetchCalls.slice(callsBefore).map(call => call.url)
  assert.ok(urls.some(url => url.startsWith('https://api.github.com/repos/anthropics/')), 'Claude is fetched')
  assert.ok(urls.some(url => url.startsWith('https://api.github.com/repos/google-gemini/')), 'Gemini is fetched')
  assert.equal(fixture.notifications.length, 0)
})

test('many Claude Code items do not push out older items of other sources', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  const otherCounts = () => {
    const counts = new Map<string, number>()
    for (const update of runtime.getState().updates as Array<{ sourceId: string }>) {
      if (update.sourceId !== 'claude-code') counts.set(update.sourceId, (counts.get(update.sourceId) ?? 0) + 1)
    }
    return counts
  }
  const before = otherCounts()
  assert.ok(before.size >= 3)
  const releases = Array.from({ length: 10 }, (_, release) => ({
    tag_name: `v2.2.${release}`,
    published_at: new Date(Date.parse('2026-10-28T07:00:00Z') - release * 60_000).toISOString(),
    html_url: `https://github.com/anthropics/claude-code/releases/tag/v2.2.${release}`,
    body: Array.from({ length: 100 }, (_, item) => `- Fixed issue ${release}-${item}.`).join('\n'),
  }))
  fixture.setResponse(SOURCE_DEFINITIONS.find(source => source.id === 'claude-code')!.url, { status: 200, body: JSON.stringify(releases) })
  await fixture.getPanelHandler()!({ type: 'radar:retry-source', sourceId: 'claude-code' })
  const claudeCodeCount = (runtime.getState().updates as Array<{ sourceId: string }>).filter(update => update.sourceId === 'claude-code').length
  // 每版 100 條、共 10 版正好填滿 Claude Code 自己的 1000 筆；總數上限若也是 1000，其他來源會全部被砍掉。
  assert.equal(claudeCodeCount, 1000)
  assert.deepEqual(otherCounts(), before)
})

test('a manual refresh during another sync runs after it and fetches every source', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  const handler = fixture.getPanelHandler()!
  const releaseFetches = fixture.pauseFetches()
  const retry = handler({ type: 'radar:retry-source', sourceId: 'claude-code' })
  await new Promise(resolve => setImmediate(resolve))
  const callsBefore = fixture.fetchCalls.length
  const manual = handler({ type: 'radar:refresh' })
  releaseFetches()
  await Promise.all([retry, manual])
  const urls = fixture.fetchCalls.slice(callsBefore).map(call => call.url)
  assert.ok(urls.some(url => url.endsWith('/changelog.md') && url.includes('developers.openai.com')), 'OpenAI is fetched')
  assert.ok(urls.some(url => url.startsWith('https://api.github.com/repos/google-gemini/')), 'Gemini is fetched')
  assert.ok(urls.some(url => url.includes('platform.claude.com')), 'Claude Platform is fetched')
})

test('a sync that rejects does not stop the next settings change or the queued syncs', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  const warn = fixture.api.log.warn
  fixture.api.log.warn = async () => { throw new Error('rpc_failed') }
  fixture.failures.add('https://developers.openai.com/api/docs/changelog.md')
  const releaseFetches = fixture.pauseFetches()
  const running = runtime.refresh({ force: true })
  await fixture.changeSettings({ showGemini: false })
  releaseFetches()
  await running
  fixture.api.log.warn = warn
  await waitFor(() => (runtime.getState().disabledAi as string[]).includes('google'), 'the settings change to apply')
  assert.deepEqual([...runtime.getState().disabledAi], ['google'])
})

test('settings that cannot be read at startup keep the stored AI choice', async () => {
  const fixture = createApiFixture()
  fixture.setSettings({ showGemini: false })
  const first = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await first.start()
  fixture.api.settings.get = async () => { throw new Error('disabled') }
  const second = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await second.start()
  assert.deepEqual([...second.getState().disabledAi], ['google'])
  assert.equal(fixture.fetchCalls.some(call => call.url.startsWith('https://api.github.com/repos/google-gemini/')), false, 'Gemini stays off')
  assert.deepEqual((fixture.storage.get('radar-state') as { disabledAi: string[] }).disabledAi, ['google'])

  const empty = createApiFixture()
  empty.api.settings.get = async () => { throw new Error('disabled') }
  const fresh = createUpdateRadarRuntime(empty.api, { now: empty.now })
  await fresh.start()
  assert.deepEqual([...fresh.getState().disabledAi], [], 'with nothing stored every AI is shown')
})

test('a settings change while startup reads the settings wins over the older read', async () => {
  const fixture = createApiFixture()
  const get = fixture.api.settings.get
  let releaseRead!: () => void
  const readGate = new Promise<void>(resolve => { releaseRead = resolve })
  let reading = false
  fixture.api.settings.get = async () => {
    const value = await get()
    reading = true
    await readGate
    return value
  }
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  const startup = runtime.start()
  await waitFor(() => reading, 'startup to read the settings')
  await fixture.changeSettings({ showOpenAi: false })
  releaseRead()
  await startup
  assert.deepEqual([...runtime.getState().disabledAi], ['openai'])
})

test('settings changed while the plugin was off are stored at startup even when nothing is due', async () => {
  const fixture = createApiFixture()
  const first = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await first.start()
  fixture.setSettings({ showGemini: false })
  const second = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  const callsBefore = fixture.fetchCalls.length
  await second.start()
  assert.equal(fixture.fetchCalls.length, callsBefore, 'no source is due yet')
  assert.deepEqual((fixture.storage.get('radar-state') as { disabledAi: string[] }).disabledAi, ['google'])
})

test('known ids skip Claude Code versions the budget dropped and keep dropped items of other sources', () => {
  const release = (version: string, index: number) => ({ id: `cc-${version}-${index}`, sourceId: 'claude-code', version })
  const kept = [release('v2.1.10', 0), { id: 'gemini-new', sourceId: 'gemini-api', version: null }]
  const droppedRelease = Array.from({ length: 900 }, (_, index) => release('v2.1.9', index))
  const droppedOld = Array.from({ length: 17 }, (_, index) => ({ id: `old-deprecation-${index}`, sourceId: 'openai-deprecations', version: null }))
  const compared = [...kept, ...droppedRelease, ...droppedOld]
  const known = new Set([...compared.map(update => update.id), 'older-known'])
  const ids = knownIdsAfterFit(compared, kept, known)
  assert.deepEqual(ids.slice(0, 2), ['cc-v2.1.10-0', 'gemini-new'])
  assert.equal(ids.some(id => id.startsWith('cc-v2.1.9-')), false, 'older Claude Code versions are already covered by the version check')
  const stored = storedStateFor({ updates: kept, knownIds: ids, sources: [] }) as { knownIds: string[] }
  for (const update of droppedOld) assert.ok(stored.knownIds.includes(update.id), `${update.id} is still remembered`)
  assert.ok(stored.knownIds.includes('older-known'))

  const noneKept = knownIdsAfterFit(droppedRelease.slice(0, 3), [], new Set(droppedRelease.slice(0, 3).map(update => update.id)))
  assert.equal(noneKept.length, 3, 'with no Claude Code version kept, its ids are still remembered')
})

test('turning an AI off during a sync applies before the next queued sync', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  const handler = fixture.getPanelHandler()!
  const callsBefore = fixture.fetchCalls.length
  const releaseFetches = fixture.pauseFetches()
  const running = handler({ type: 'radar:refresh' })
  await new Promise(resolve => setImmediate(resolve))
  await fixture.changeSettings({ showGemini: false })
  const queued = handler({ type: 'radar:refresh' })
  releaseFetches()
  await Promise.all([running, queued])
  const urls = fixture.fetchCalls.slice(callsBefore).map(call => call.url)
  const count = (match: (url: string) => boolean) => urls.filter(match).length
  // 進行中的那次停在第一個來源時就關掉了 Gemini：它不再抓 Gemini，排在後面的那次也不抓（第 13 項起；原本當輪仍會抓一次並通知）。
  assert.equal(count(url => url.startsWith('https://api.github.com/repos/google-gemini/')), 0)
  assert.equal(count(url => url.includes('aistudio.google.com')), 0)
  assert.equal(count(url => url.includes('platform.claude.com/docs/en/release-notes')), 2, 'both syncs ran')
  assert.deepEqual([...runtime.getState().disabledAi], ['google'])
})

test('an AI turned off during a sync is not notified, even when its source was already read in that sync', async () => {
  const newGeminiRelease = JSON.stringify([
    geminiRelease('v0.3.0', '2026-10-28T20:00:00Z', ['feat(cli): add a new command by @a in https://github.com/google-gemini/gemini-cli/pull/10']),
    ...JSON.parse(geminiCliReleases),
  ])
  for (const when of ['before Gemini is read', 'after Gemini is read'] as const) {
    const fixture = createApiFixture()
    const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
    await runtime.start()
    fixture.setGeminiCliBody(newGeminiRelease)
    const fetch = fixture.api.net.fetch
    const trigger = when === 'before Gemini is read' ? 'https://developers.openai.com/' : 'https://codex-resets.com/'
    let switched = false
    fixture.api.net.fetch = async (url, options) => {
      if (!switched && url.startsWith(trigger)) {
        switched = true
        void fixture.changeSettings({ showGemini: false })
      }
      return fetch(url, options)
    }
    const callsBefore = fixture.fetchCalls.length
    await runtime.refresh({ force: true })
    assert.equal(switched, true, when)
    assert.deepEqual(fixture.notifications.map(item => item.title), [], when)
    const geminiFetches = fixture.fetchCalls.slice(callsBefore).filter(call => call.url.startsWith('https://api.github.com/repos/google-gemini/')).length
    assert.equal(geminiFetches, when === 'before Gemini is read' ? 0 : 1, when)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual([...runtime.getState().disabledAi], ['google'], when)
  }
})

test('turning an AI off and on again within one sync treats it as reopened: it is fetched right after and only sets the baseline', async () => {
  const newGeminiRelease = JSON.stringify([
    geminiRelease('v0.3.0', '2026-10-28T20:00:00Z', ['feat(cli): add a new command by @a in https://github.com/google-gemini/gemini-cli/pull/10']),
    ...JSON.parse(geminiCliReleases),
  ])
  // early：Gemini 輪到之前就關掉又打開；late：Gemini 輪到之前關掉、輪過之後才打開。
  for (const when of ['early', 'late'] as const) {
    const fixture = createApiFixture()
    const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
    await runtime.start()
    fixture.setGeminiCliBody(newGeminiRelease)
    const fetch = fixture.api.net.fetch
    let step = 0
    fixture.api.net.fetch = async (url, options) => {
      if (step === 0 && url.startsWith('https://developers.openai.com/')) {
        step = 1
        void fixture.changeSettings({ showGemini: false })
        if (when === 'early') {
          for (let index = 0; index < 3; index += 1) await new Promise(resolve => setImmediate(resolve))
          void fixture.changeSettings({ showGemini: true })
        }
      }
      if (when === 'late' && step === 1 && url.startsWith('https://codex-resets.com/')) {
        step = 2
        void fixture.changeSettings({ showGemini: true })
      }
      return fetch(url, options)
    }
    await runtime.refresh({ force: true })
    for (let index = 0; index < 60; index += 1) await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(fixture.notifications.map(item => item.title), [], when)
    const state = runtime.getState() as { disabledAi: string[], baselineSourceIds: string[], updates: Array<{ sourceId: string, version?: string }> }
    assert.deepEqual([...state.disabledAi], [], when)
    assert.ok(state.updates.some(update => update.sourceId === 'gemini-cli' && update.version === 'v0.3.0'), `${when}: Gemini is fetched right after the sync`)
    assert.ok(state.baselineSourceIds.includes('gemini-cli'), when)
  }
})

test('turning an AI off and on again while earlier settings are still being saved still treats it as reopened', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  fixture.setGeminiCliBody(JSON.stringify([
    geminiRelease('v0.3.0', '2026-10-28T20:00:00Z', ['feat(cli): add a new command by @a in https://github.com/google-gemini/gemini-cli/pull/10']),
    ...JSON.parse(geminiCliReleases),
  ]))
  // 關掉 OpenAI 的設定正在寫入存檔時，關掉又打開 Gemini；兩次切換不能被合併成「沒變」。
  const set = fixture.api.storage.set
  let toggled = false
  fixture.api.storage.set = async (key, value) => {
    if (!toggled && key === 'radar-state') {
      toggled = true
      void fixture.changeSettings({ showGemini: false })
      for (let index = 0; index < 3; index += 1) await new Promise(resolve => setImmediate(resolve))
      void fixture.changeSettings({ showGemini: true })
    }
    return set(key, value)
  }
  await fixture.changeSettings({ showOpenAi: false })
  for (let index = 0; index < 60; index += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(toggled, true)
  const state = runtime.getState() as { disabledAi: string[], updates: Array<{ sourceId: string, version?: string }> }
  assert.deepEqual([...state.disabledAi], ['openai'])
  assert.ok(state.updates.some(update => update.sourceId === 'gemini-cli' && update.version === 'v0.3.0'), 'Gemini is fetched right away')
  await runtime.refresh({ force: true })
  assert.deepEqual(fixture.notifications.map(item => item.title), [])
})

test('an AI turned off and on during a sync that never finished is still treated as reopened after a restart', async () => {
  const fixture = createApiFixture()
  const first = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await first.start()
  // 外掛在同步途中被停用：之後的抓取永遠不會完成，也不會再寫入存檔。
  const hanging = { ...fixture.api, net: { fetch: () => new Promise<never>(() => {}) } }
  const stopped = createUpdateRadarRuntime(hanging as typeof fixture.api, { now: fixture.now })
  await stopped.start().catch(() => {})
  void stopped.refresh({ force: true })
  await new Promise(resolve => setImmediate(resolve))
  void fixture.changeSettings({ showGemini: false })
  for (let index = 0; index < 3; index += 1) await new Promise(resolve => setImmediate(resolve))
  await fixture.changeSettings({ showGemini: true })

  fixture.setGeminiCliBody(JSON.stringify([
    geminiRelease('v0.3.0', '2026-10-28T20:00:00Z', ['feat(cli): add a new command by @a in https://github.com/google-gemini/gemini-cli/pull/10']),
    ...JSON.parse(geminiCliReleases),
  ]))
  const restarted = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await restarted.start()
  await restarted.refresh({ force: true })
  assert.deepEqual(fixture.notifications.map(item => item.title), [])
  const state = restarted.getState() as { updates: Array<{ sourceId: string, version?: string }> }
  assert.ok(state.updates.some(update => update.sourceId === 'gemini-cli' && update.version === 'v0.3.0'))
  assert.deepEqual(fixture.storage.get('radar-turned-off'), [], 'the record is cleared once applied')
})

test('a stored turned-off record keeps the AI skipped while settings cannot be read, and settings are read again before each sync', async () => {
  const newGeminiRelease = JSON.stringify([
    geminiRelease('v0.3.0', '2026-10-28T20:00:00Z', ['feat(cli): add a new command by @a in https://github.com/google-gemini/gemini-cli/pull/10']),
    ...JSON.parse(geminiCliReleases),
  ])
  for (const hostShowsGemini of [false, true]) {
    const fixture = createApiFixture()
    const first = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
    await first.start()
    // 上一次執行在 Gemini 關掉後、套用之前就停了；宿主目前的開關是 hostShowsGemini，這次啟動讀不到設定。
    fixture.storage.set('radar-turned-off', ['google'])
    fixture.setSettings({ showGemini: hostShowsGemini })
    fixture.setGeminiCliBody(newGeminiRelease)
    const get = fixture.api.settings.get
    fixture.api.settings.get = async () => { throw new Error('disabled') }
    const restarted = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
    const callsBefore = fixture.fetchCalls.length
    await restarted.start()
    await restarted.refresh({ force: true })
    const geminiFetches = () => fixture.fetchCalls.slice(callsBefore).filter(call => call.url.includes('google-gemini') || call.url.includes('aistudio.google.com')).length
    assert.equal(geminiFetches(), 0, `${hostShowsGemini}: not fetched while the setting is unknown`)
    assert.deepEqual(fixture.notifications.map(item => item.title), [], `${hostShowsGemini}`)
    assert.deepEqual(fixture.storage.get('radar-turned-off'), ['google'], `${hostShowsGemini}: the record is kept`)

    // 設定又讀得到：下一次同步前先讀設定並套用。
    fixture.api.settings.get = get
    await restarted.refresh({ force: true })
    const state = restarted.getState() as { disabledAi: string[], updates: Array<{ sourceId: string, version?: string }> }
    assert.deepEqual([...state.disabledAi], hostShowsGemini ? [] : ['google'], `${hostShowsGemini}`)
    assert.equal(state.updates.some(update => update.sourceId === 'gemini-cli' && update.version === 'v0.3.0'), hostShowsGemini, `${hostShowsGemini}`)
    assert.deepEqual(fixture.notifications.map(item => item.title), [], `${hostShowsGemini}: reopened silently or stays off`)
    assert.deepEqual(fixture.storage.get('radar-turned-off'), [], `${hostShowsGemini}`)
  }
})

test('the turned-off record is kept when the main state cannot be saved, so a restart still reopens silently', async () => {
  const fixture = createApiFixture()
  const first = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await first.start()
  // 宿主的儲存上限調低後，radar-state 寫不進去；小的記錄寫得進去。
  const set = fixture.api.storage.set
  fixture.api.storage.set = async (key, value) => {
    if (key === 'radar-state') throw new Error('too_large')
    return set(key, value)
  }
  await fixture.changeSettings({ showGemini: false })
  await fixture.changeSettings({ showGemini: true })
  assert.deepEqual(fixture.storage.get('radar-turned-off'), ['google'])

  fixture.api.storage.set = set
  fixture.setGeminiCliBody(JSON.stringify([
    geminiRelease('v0.3.0', '2026-10-28T20:00:00Z', ['feat(cli): add a new command by @a in https://github.com/google-gemini/gemini-cli/pull/10']),
    ...JSON.parse(geminiCliReleases),
  ]))
  const restarted = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await restarted.start()
  await restarted.refresh({ force: true })
  assert.deepEqual(fixture.notifications.map(item => item.title), [])
  const state = restarted.getState() as { updates: Array<{ sourceId: string, version?: string }> }
  assert.ok(state.updates.some(update => update.sourceId === 'gemini-cli' && update.version === 'v0.3.0'))
  assert.deepEqual(fixture.storage.get('radar-turned-off'), [], 'cleared once the state is saved')
})

test('an AI found turned off when settings are read again or at startup is recorded even when the main state cannot be saved', async () => {
  const newGeminiRelease = JSON.stringify([
    geminiRelease('v0.3.0', '2026-10-28T20:00:00Z', ['feat(cli): add a new command by @a in https://github.com/google-gemini/gemini-cli/pull/10']),
    ...JSON.parse(geminiCliReleases),
  ])
  for (const settingsReadable of [false, true]) {
    const fixture = createApiFixture()
    const first = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
    await first.start()
    // 外掛沒在執行時宿主把 Gemini 關掉；這次啟動 radar-state 寫不進去（儲存上限調低），小的記錄寫得進去。
    fixture.setSettings({ showGemini: false })
    const set = fixture.api.storage.set
    fixture.api.storage.set = async (key, value) => {
      if (key === 'radar-state') throw new Error('too_large')
      return set(key, value)
    }
    const get = fixture.api.settings.get
    if (!settingsReadable) fixture.api.settings.get = async () => { throw new Error('disabled') }
    const second = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
    await second.start()
    // 讀不到設定時，下一次同步前重讀才知道 Gemini 已關掉；讀得到時在啟動時就套用。
    fixture.api.settings.get = get
    await second.refresh({ force: true })
    assert.deepEqual([...(second.getState() as { disabledAi: string[] }).disabledAi], ['google'], `${settingsReadable}`)
    assert.deepEqual(fixture.storage.get('radar-turned-off'), ['google'], `${settingsReadable}: recorded although radar-state was not saved`)

    // 之後在外掛沒執行時重新打開 Gemini，期間出了新版；這次存得進去。
    fixture.api.storage.set = set
    fixture.setSettings({ showGemini: true })
    fixture.setGeminiCliBody(newGeminiRelease)
    const third = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
    await third.start()
    await third.refresh({ force: true })
    assert.deepEqual(fixture.notifications.map(item => item.title), [], `${settingsReadable}: reopened silently`)
    const state = third.getState() as { updates: Array<{ sourceId: string, version?: string }> }
    assert.ok(state.updates.some(update => update.sourceId === 'gemini-cli' && update.version === 'v0.3.0'), `${settingsReadable}`)
    assert.deepEqual(fixture.storage.get('radar-turned-off'), [], `${settingsReadable}: cleared once the state is saved`)
  }
})

test('a reopened AI whose catch-up fetch was interrupted is fetched right away after a restart', async () => {
  const fixture = createApiFixture()
  const first = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await first.start()
  await fixture.changeSettings({ showGemini: false })
  // 重新打開後的立即補抓卡在 Gemini CLI，接著外掛被停用。
  const fetch = fixture.api.net.fetch
  fixture.api.net.fetch = async (url, options) => (url.includes('google-gemini') ? new Promise<never>(() => {}) : fetch(url, options))
  await fixture.changeSettings({ showGemini: true })

  fixture.api.net.fetch = fetch
  fixture.setGeminiCliBody(JSON.stringify([
    geminiRelease('v0.3.0', '2026-10-28T20:00:00Z', ['feat(cli): add a new command by @a in https://github.com/google-gemini/gemini-cli/pull/10']),
    ...JSON.parse(geminiCliReleases),
  ]))
  const restarted = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await restarted.start()
  const state = restarted.getState() as { updates: Array<{ sourceId: string, version?: string }> }
  assert.ok(state.updates.some(update => update.sourceId === 'gemini-cli' && update.version === 'v0.3.0'), 'fetched at startup, not at the old schedule')
  assert.deepEqual(fixture.notifications.map(item => item.title), [])
})

test('notifications sent one by one skip an AI that is turned off while an earlier one is being sent', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  // 先送較舊的 Gemini CLI 版本通知，送出期間關掉 Claude，接著的 Claude Code 版本通知不應送出。
  fixture.setGeminiCliBody(JSON.stringify([
    geminiRelease('v0.3.0', '2026-10-27T20:00:00Z', ['feat(cli): add a new command by @a in https://github.com/google-gemini/gemini-cli/pull/10']),
    ...JSON.parse(geminiCliReleases),
  ]))
  fixture.setGithubBody(JSON.stringify([release('v2.2.0', '2026-10-28T04:00:00Z', ['Added a.']), ...JSON.parse(githubReleases)]))
  const notify = fixture.api.feed.notify
  let switched = false
  fixture.api.feed.notify = async (item) => {
    if (!switched) {
      switched = true
      void fixture.changeSettings({ showClaude: false })
      for (let index = 0; index < 3; index += 1) await new Promise(resolve => setImmediate(resolve))
    }
    return notify(item)
  }
  await runtime.refresh({ force: true })
  assert.equal(switched, true)
  assert.deepEqual(fixture.notifications.map(item => item.title), ['Gemini CLI v0.3.0 已發布'])
})

test('turning OpenAI off while the X profile is loading stops the post detail requests', async () => {
  const fixture = createApiFixture()
  const postId = '2115330127886463246'
  fixture.setXProfileBody(profileHtml([profilePost(postId, '2026-10-28T07:30:00Z', 'Today post.')]))
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  const fetch = fixture.api.net.fetch
  fixture.api.net.fetch = async (url, options) => {
    if (url === 'https://x.com/thsottiaux') void fixture.changeSettings({ showOpenAi: false })
    return fetch(url, options)
  }
  const callsBefore = fixture.fetchCalls.length
  await runtime.refresh({ force: true })
  const urls = fixture.fetchCalls.slice(callsBefore).map(call => call.url)
  assert.ok(urls.includes('https://x.com/thsottiaux'))
  assert.equal(urls.some(url => url.startsWith('https://x.com/thsottiaux/status/')), false)
})

test('an AI turned back on while the plugin was off is fetched at startup even when it is not due', async () => {
  const fixture = createApiFixture()
  const first = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await first.start()
  await fixture.changeSettings({ showClaude: false })
  // 外掛關閉期間在設定頁重新打開：沒有變更事件，Claude 的來源也還沒到下次讀取時間。
  fixture.setSettings({ showClaude: true })
  const second = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  const callsBefore = fixture.fetchCalls.length
  await second.start()
  const urls = fixture.fetchCalls.slice(callsBefore).map(call => call.url)
  assert.ok(urls.some(url => url.startsWith('https://api.github.com/repos/anthropics/')), 'Claude Code is fetched')
  assert.ok(urls.some(url => url.includes('platform.claude.com')), 'Claude Platform is fetched')
  assert.equal(urls.some(url => url.includes('developers.openai.com')), false, 'sources that are not due wait for their interval')
  assert.equal(fixture.notifications.length, 0)
})

test('stored state from older parse rules does not reuse validators, so an upgrade reparses even when upstream is unchanged', async () => {
  const fixture = createApiFixture()
  const claudeCodeUrl = SOURCE_DEFINITIONS.find(source => source.id === 'claude-code')!.url
  fixture.setResponseHeaders(claudeCodeUrl, { etag: '"releases-1"' })
  const first = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await first.start()
  const stored = fixture.storage.get('radar-state') as { parserVersion?: number, sources: Array<{ id: string, validators?: unknown }> }
  assert.equal(stored.parserVersion, PARSER_VERSION)
  assert.ok(stored.sources.find(source => source.id === 'claude-code')?.validators, 'the first sync stored an ETag')

  // 上游內容沒變：帶 ETag 就回 304；不帶時回同一份內容，新規則多讀出一個較舊的版本。
  const fetch = fixture.api.net.fetch
  fixture.api.net.fetch = async (url: string, options: { headers?: Record<string, string> } = {}) => {
    if (url !== claudeCodeUrl) return fetch(url, options)
    fixture.fetchCalls.push({ url, headers: structuredClone(options.headers ?? {}) })
    if (options.headers?.['if-none-match']) return { status: 304, headers: {}, body: '' }
    const releases = JSON.parse(githubReleases) as Array<Record<string, string>>
    return { status: 200, headers: { etag: '"releases-1"' }, body: JSON.stringify([...releases, {
      tag_name: 'v1.9.0', published_at: '2026-10-10T04:00:00Z',
      html_url: 'https://github.com/anthropics/claude-code/releases/tag/v1.9.0', body: '- Added an older change.',
    }]) }
  }
  const versions = (runtime: { getState: () => { updates: unknown[] } }) => [...new Set((runtime.getState().updates as Array<{ sourceId: string, version?: string }>)
    .filter(update => update.sourceId === 'claude-code').map(update => update.version))]

  const sameRules = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await sameRules.start()
  await fixture.getPanelHandler()!({ type: 'radar:retry-source', sourceId: 'claude-code' })
  assert.deepEqual(versions(sameRules), ['v2.1.0', 'v2.0.0'], 'with the same rules a 304 keeps the stored result')

  const { parserVersion: _parserVersion, ...olderRules } = fixture.storage.get('radar-state') as Record<string, unknown>
  fixture.storage.set('radar-state', olderRules)
  const callsBefore = fixture.fetchCalls.length
  const upgraded = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await upgraded.start()
  const claudeCalls = fixture.fetchCalls.slice(callsBefore).filter(call => call.url === claudeCodeUrl)
  assert.equal(claudeCalls.length, 1, 'the upgrade fetches right away instead of waiting for the next interval')
  assert.equal(claudeCalls[0].headers['if-none-match'], undefined)
  assert.deepEqual(versions(upgraded), ['v2.1.0', 'v2.0.0', 'v1.9.0'])
  assert.equal(fixture.notifications.length, 0, 'older versions read again after the upgrade are not notified')
  assert.equal((fixture.storage.get('radar-state') as { parserVersion?: number }).parserVersion, PARSER_VERSION)
})

test('plugin settings win over the AI choice saved in storage at startup', async () => {
  const fixture = createApiFixture()
  const first = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await first.start()
  fixture.storage.set('radar-state', { ...(fixture.storage.get('radar-state') as object), disabledAi: ['google'] })
  fixture.setSettings({ showClaude: false })
  const second = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await second.start()
  assert.deepEqual([...second.getState().disabledAi], ['anthropic'])
  assert.equal(fixture.notifications.length, 0)
})

test('the panel hides the sources, updates and Codex reset of an AI that is turned off', () => {
  type VisibleRadar = { sources: Array<{ id: string }>, updates: Array<{ id: string }>, codexReset: unknown, baselineSourceIds: string[] }
  const visibleRadarState = runInNewContext(`(${panelFunctionSource('visibleRadarState')})`) as (radar: unknown) => VisibleRadar
  const radar = {
    disabledAi: ['openai'],
    sources: [{ id: 'openai-api', ai: 'openai' }, { id: 'codex-resets', ai: 'openai' }, { id: 'claude-code', ai: 'anthropic' }],
    updates: [{ id: 'a', sourceId: 'openai-api' }, { id: 'b', sourceId: 'claude-code' }],
    codexReset: { latestReset: { id: 'r' } },
    baselineSourceIds: ['openai-api', 'claude-code'],
  }
  const visible = visibleRadarState(radar)
  assert.deepEqual(visible.sources.map(source => source.id), ['claude-code'])
  assert.deepEqual(visible.updates.map(update => update.id), ['b'])
  assert.equal(visible.codexReset, null)
  assert.deepEqual([...visible.baselineSourceIds], ['claude-code'])
  const legacy = { sources: [{ id: 'openai-api' }], updates: [], codexReset: null }
  assert.equal(visibleRadarState(legacy), legacy)

  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  const receiveStart = panelSource.lastIndexOf('function receiveState(rawRadar)')
  const receive = panelSource.slice(receiveStart, panelSource.indexOf('\n}\n', receiveStart) + 2)
  assert.match(receive, /const radar = visibleRadarState\(expandRadarState\(rawRadar\)\)/)
  assert.match(receive, /state\.activeTab === 'reset' && elements\.tabs\.reset\.hidden\) activateTab\('overview'\)/)
  assert.match(panelFunctionSource('renderOverview'), /要隱藏某個 AI，到插件設定調整。/)
  assert.doesNotMatch(panelSource, /radar:set-ai|renderAiToggles|ai-toggle/)
  assert.match(panelFunctionSource('renderOverviewAlerts'), /state\.radar\?\.aiSettingsAllOff === true[\s\S]*插件設定把 AI 全部關掉了，先全部顯示/)
  // Codex 重設分頁隱藏時，剩下的分頁要平分整列，不能留一個空欄。
  const styles = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  const tabsRule = styles.match(/\n\.radar-tabs \{[^}]*\}/)?.[0] ?? ''
  assert.match(tabsRule, /grid-auto-flow: column;/)
  assert.match(tabsRule, /grid-auto-columns: minmax\(0, 1fr\);/)
  assert.doesNotMatch(tabsRule, /grid-template-columns/)
  // 總覽的列間距由各項的下邊距提供，隱藏的警示列、Codex 列與 X 今日列不會留下空的間距。
  const overviewRule = styles.match(/\n\.overview-grid \{[^}]*\}/)?.[0] ?? ''
  assert.match(overviewRule, /gap: 0 12px;/)
  assert.match(styles, /\.overview-grid > :is\(#overview-alerts, #summary-grid, #codex-overview-status, #x-summary-section\) \{ margin-bottom: 12px; \}/)
  const desktop = styles.slice(styles.indexOf('@media (min-width: 900px)'))
  assert.match(desktop.slice(0, desktop.indexOf('\n}\n')), /row-gap: 0;[\s\S]*\.overview-grid > \.overview-highlights \{ margin-bottom: 0; \}/)
  assert.doesNotMatch(styles, /\.overview-grid[^{]*\{[^}]*row-gap: 12px/)
})

test('Gemini API changelog uses the bold lead as title and judges the change type from it', () => {
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'gemini-api')!
  const updates = parseDatedMarkdown(definition, geminiChangelogMarkdown)
  assert.deepEqual(updates.map(update => [update.publishedAt, update.title, update.changeType]), [
    ['2026-10-27', 'Gemini Example ( gemini-example ) generally available (GA)', 'added'],
    ['2026-10-27', 'Gemini Old deprecation', 'deprecated'],
    ['2026-10-20', 'Batch API file inputs', 'added'],
  ])
  assert.equal(updates[0].category, 'new-model')
  assert.equal(updates.every(update => update.provider === 'google' && update.sourceUrl === definition.publicUrl), true)
  assert.equal(definition.maxItems, 24)
  const long = parseDatedMarkdown(definition, `## October 27, 2026 {#10-27-2026}\n\n*   **Long entry**: ${'Detail sentence. '.repeat(60)}`)
  assert.equal(long[0].summary.length <= 320, true)
  assert.equal(updates.some(update => /Agent Context|llms\.txt/.test(`${update.title} ${update.summary}`)), false)
})

test('Gemini CLI keeps stable releases and cleans GitHub generated pull request lists', () => {
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'gemini-cli')!
  const updates = parseGithubReleases(definition, geminiCliReleases)
  assert.deepEqual(updates.map(update => [update.version, update.title, update.changeType]), [
    ['v0.2.0', 'Add a /resume command', 'added'],
    ['v0.2.0', 'Stop retries on abort', 'fixed'],
    ['v0.1.1', 'Patch release: cherry-picked 34a994f.', 'fixed'],
  ])
  assert.equal(updates[0].sourceUrl, 'https://github.com/google-gemini/gemini-cli/releases/tag/v0.2.0')
  assert.equal(updates.every(update => update.category === 'developer-tool'), true)
  assert.equal(updates.some(update => /made their first contribution|Full Changelog|@a|pull\/3/.test(`${update.title} ${update.summary}`)), false)

  const maintenanceOnly = JSON.stringify([geminiRelease('v0.2.1', '2026-10-27T20:00:00Z', ['chore(release): bump version by @r in https://github.com/google-gemini/gemini-cli/pull/7'])])
  assert.deepEqual(parseGithubReleases(definition, maintenanceOnly).map(update => update.title), ['Bump version'])
})

test('Gemini API bold titles that wrap onto a second line stay whole', () => {
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'gemini-api')!
  const markdown = `## October 27, 2026 {#10-27-2026}\n\n*   **Gemini Old Pro and Gemini Old Flash models\n    deprecation**: \`gemini-old-pro\` shuts down on November 30, 2026. Use newer models.\n`
  const [update] = parseDatedMarkdown(definition, markdown)
  assert.equal(update.title, 'Gemini Old Pro and Gemini Old Flash models deprecation')
  assert.equal(update.changeType, 'deprecated')
  const [legacy] = parseDatedMarkdown({ ...definition, boldLeadTitles: false }, markdown)
  // Gemini 是 0.5.0 才加的來源，沒有已發布的識別碼要相容；識別碼直接用讀到的完整標題。
  assert.notEqual(update.id, legacy.id)
  const [single] = parseDatedMarkdown(definition, geminiChangelogMarkdown)
  assert.equal(single.title, 'Gemini Example ( gemini-example ) generally available (GA)')
})

test('Gemini API bold titles that say something is no longer available are removals', () => {
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'gemini-api')!
  const updates = parseDatedMarkdown(definition, `## October 27, 2026 {#10-27-2026}\n\n*   **Gemini Old Flash no longer available**: Use a newer model.\n\n*   **Live API preview discontinued**: Moves to the stable API next month.\n`)
  assert.deepEqual(updates.map(update => update.changeType), ['removed', 'deprecated'])
  const notRemovals = parseDatedMarkdown(definition, `## October 27, 2026 {#10-27-2026}\n\n*   **Thinking can now be turned off for Gemini Flash**: New option.\n\n*   **Fixed unavailable errors in Live API**: Fewer errors.\n\n*   **Gemini Old Pro is no longer available**: Use a newer model.\n`)
  assert.deepEqual(notRemovals.map(update => update.changeType), ['added', 'fixed', 'removed'])
})

test('Gemini CLI releases with handwritten notes and no What\'s Changed list keep their bullets', () => {
  const definition = SOURCE_DEFINITIONS.find(source => source.id === 'gemini-cli')!
  const handwritten = JSON.stringify([{
    tag_name: 'v0.4.0', published_at: '2026-10-28T04:00:00Z', prerelease: false, draft: false,
    html_url: 'https://github.com/google-gemini/gemini-cli/releases/tag/v0.4.0',
    body: '## Highlights\n\n* Added a new theme picker.\n\n## Fixes\n\n* Fixed slow startup on Windows.\n\n## New Contributors\n* @someone made their first contribution in https://github.com/google-gemini/gemini-cli/pull/1\n\n**Full Changelog**: https://github.com/google-gemini/gemini-cli/compare/v0.3.0...v0.4.0',
  }])
  const updates = parseGithubReleases(definition, handwritten)
  assert.deepEqual(updates.map(update => [update.version, update.title]), [
    ['v0.4.0', 'Added a new theme picker.'],
    ['v0.4.0', 'Fixed slow startup on Windows.'],
  ])
  assert.equal(updates.some(update => /Fixes|Full Changelog|first contribution/.test(`${update.title} ${update.summary}`)), false)
  const generated = JSON.parse(geminiCliReleases) as Array<Record<string, unknown>>
  const withoutContributors = JSON.stringify([{ ...generated[1], body: '## What\'s Changed\n* feat(cli): add a /resume command by @a in https://github.com/google-gemini/gemini-cli/pull/3\n\n**Full Changelog**: https://github.com/google-gemini/gemini-cli/compare/v0.1.0...v0.2.0' }])
  const [onlyChange] = parseGithubReleases(definition, withoutContributors)
  assert.equal(onlyChange.title, 'Add a /resume command')
  assert.doesNotMatch(`${onlyChange.title} ${onlyChange.summary}`, /Full Changelog/)
})

test('Gemini CLI versions and Gemini API days notify separately from Claude', () => {
  const cli = SOURCE_DEFINITIONS.find(source => source.id === 'gemini-cli')!
  const api = SOURCE_DEFINITIONS.find(source => source.id === 'gemini-api')!
  const known = parseGithubReleases(cli, geminiCliReleases)
  const claudeKnown = [{ id: 'claude-known', sourceId: 'claude-code', version: 'v9.0.0' }]
  const next = parseGithubReleases(cli, JSON.stringify([geminiRelease('v0.3.0', '2026-10-28T20:00:00Z', ['feat: add themes by @a in https://github.com/google-gemini/gemini-cli/pull/8'])]))
  const days = parseDatedMarkdown(api, geminiChangelogMarkdown).filter(update => update.publishedAt === '2026-10-27')
  const entries = notificationEntries([...next, ...days], [...known, ...claudeKnown])
  assert.deepEqual(entries.map((entry: { kind: string, sourceId?: string, version?: string, updates?: unknown[] }) => entry.kind === 'release' ? `release:${entry.sourceId}:${entry.version}` : `${entry.kind}:${entry.sourceId}:${entry.updates?.length}`), [
    'release:gemini-cli:v0.3.0',
    'day:gemini-api:2',
  ])
  assert.deepEqual(notificationEntries(known.filter(update => update.version === 'v0.1.1'), [...known, ...claudeKnown]), [])
})

test('panel merges Gemini CLI versions and Gemini API days without colliding with Claude cards', () => {
  const groupKey = runInNewContext(`(() => { ${panelFunctionSource('groupKey')}; return groupKey })()`) as (update: unknown) => string | null
  assert.equal(groupKey({ sourceId: 'claude-code', version: 'v2.1.0' }), 'release:claude-code:v2.1.0')
  assert.equal(groupKey({ sourceId: 'gemini-cli', version: 'v2.1.0' }), 'release:gemini-cli:v2.1.0')
  assert.equal(groupKey({ sourceId: 'anthropic-platform', publishedAt: '2026-10-27' }), 'day:anthropic-platform:2026-10-27')
  assert.equal(groupKey({ sourceId: 'gemini-api', publishedAt: '2026-10-27' }), 'day:gemini-api:2026-10-27')
  assert.equal(groupKey({ sourceId: 'openai-api', publishedAt: '2026-10-27' }), null)
  const safeSourceUrl = runInNewContext(`(() => { ${panelFunctionSource('safeSourceUrl')}; return safeSourceUrl })()`, { xProfileUsername: () => 'thsottiaux', URL }) as (value: string) => string | null
  assert.equal(safeSourceUrl('https://github.com/anthropics/claude-code/releases-other'), null, 'only the releases page and below')
  assert.equal(safeSourceUrl('https://aistudio.google.com/docs/changelog'), 'https://aistudio.google.com/docs/changelog')
  assert.equal(safeSourceUrl('https://aistudio.google.com/apikey'), null)
  assert.equal(safeSourceUrl('https://github.com/google-gemini/gemini-cli/releases/tag/v0.2.0'), 'https://github.com/google-gemini/gemini-cli/releases/tag/v0.2.0')
  assert.equal(safeSourceUrl('https://github.com/google-gemini/other/releases'), null)
})

const packingSamples = [
  {
    id: 'anthropic-1', sourceId: 'claude-code', provider: 'anthropic', product: 'claude-code', category: 'developer-tool',
    changeType: 'improved', title: 'Changed effort to start at medium.', summary: 'Changed effort to start at medium. Set it again with /effort',
    publishedAt: '2026-12-21', effectiveAt: null, version: 'v2.1.354', previousVersion: 'v2.1.353', subjects: ['/effort'], replacement: null,
    sourceUrl: 'https://github.com/anthropics/claude-code/releases/tag/v2.1.354', position: 3,
  },
  {
    id: 'anthropic-2', sourceId: 'claude-code', provider: 'anthropic', product: 'claude-code', category: 'developer-tool',
    changeType: 'fixed', title: 'Fixed one.', summary: '', publishedAt: '2026-12-21', effectiveAt: null, version: 'v2.1.354',
    subjects: [], replacement: null, sourceUrl: 'https://github.com/anthropics/claude-code/releases/tag/v2.1.354', position: 0,
  },
  {
    id: 'openai-dep', sourceId: 'openai-deprecations', provider: 'openai', product: 'api', category: 'api-change', changeType: 'deprecated',
    title: 'Legacy models…', summary: 'Legacy models will shut down', publishedAt: null, effectiveAt: '2027-01-01', version: null,
    subjects: ['gpt-4'], replacement: 'gpt-6', sourceUrl: 'https://developers.openai.com/api/docs/deprecations',
    retirements: [{ date: '2027-01-01', model: 'gpt-4', replacement: 'gpt-6' }],
  },
  { id: 'x-1', sourceId: 'x-thsottiaux', title: 'Post', summary: 'Post', publishedAt: '2026-12-21', publishedAtTime: '2026-12-21T01:00:00.000Z', postKind: 'self-reply', replyToId: 'x-0' },
]

test('packed updates round-trip exactly and repeated values are stored once', () => {
  const packed = packUpdates(packingSamples)
  assert.equal(packed.v, PACKED_UPDATES_VERSION)
  assert.deepEqual(unpackUpdates(JSON.parse(JSON.stringify(packed))), packingSamples)
  assert.equal(packed.values.filter((value: unknown) => value === 'https://github.com/anthropics/claude-code/releases/tag/v2.1.354').length, 1)
  // 摘要以標題開頭時只存後半段。
  assert.equal(packed.rows[0][PACKED_VALUE_FIELDS.length + 3], ' Set it again with /effort')
  assert.ok(JSON.stringify(packed).length < JSON.stringify(packingSamples).length)
  assert.deepEqual(unpackUpdates({ v: 99, values: [], rows: [] }), [])
  assert.deepEqual(unpackUpdates(null), [])
  const broken = { v: PACKED_UPDATES_VERSION, values: ['claude-code'], rows: [[5], [...PACKED_VALUE_FIELDS.map(() => 9), 'id', 't', 0, '', 0, -1]] }
  assert.deepEqual(unpackUpdates(broken), [], 'rows with bad shape or value indexes are skipped')
  const polluted = JSON.parse(`{"v":${PACKED_UPDATES_VERSION},"values":[],"rows":[[${PACKED_VALUE_FIELDS.map(() => -1).join(',')},"id","t",0,"",0,-1,{"__proto__":{"polluted":true}}]]}`)
  const [restored] = unpackUpdates(polluted) as unknown as Array<Record<string, unknown>>
  assert.equal(Object.getPrototypeOf(restored), Object.prototype)
  assert.equal(restored.polluted, undefined)
})

test('the panel restores packed updates with the worker\'s own unpackUpdates', () => {
  const panelSource = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  assert.match(panelSource, /^import \{ SOURCE_DEFINITIONS, isGithubReleasePath, unpackUpdates \} from '\.\.\/dist\/core\.js'\n/)
  assert.doesNotMatch(panelSource, /function unpackUpdates\(|PACKED_UPDATES_VERSION|PACKED_VALUE_FIELDS/, 'only dist/core.js defines the packed format')
  const expand = runInNewContext(`(${panelFunctionSource('expandRadarState')})`, { unpackUpdates }) as (radar: unknown) => { updates: unknown[] }
  const packed = JSON.parse(JSON.stringify(packUpdates(packingSamples)))
  const expanded = expand({ schemaVersion: 6, packedUpdates: packed, knownIds: ['old'], sources: [] })
  assert.deepEqual(JSON.parse(JSON.stringify(expanded.updates)), unpackUpdates(packed))
  assert.equal(Object.hasOwn(expanded, 'packedUpdates'), false)
  assert.equal(Object.hasOwn(expanded, 'knownIds'), false)
  const legacy = { schemaVersion: 5, updates: [] }
  assert.equal(expand(legacy), legacy, 'stored state from 0.4.4 and earlier is used as is')
})

test('state is stored packed with only the extra known ids and reloads to the same state', async () => {
  const fixture = createApiFixture()
  const runtime = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  await runtime.start()
  const state = runtime.getState()
  const stored = fixture.storage.get('radar-state') as { schemaVersion: number, packedUpdates: unknown, knownIds: string[] }
  assert.equal(stored.schemaVersion, 6)
  assert.equal(Object.hasOwn(stored, 'updates'), false)
  assert.deepEqual(unpackUpdates(stored.packedUpdates), state.updates)
  const currentIds = new Set((state.updates as Array<{ id: string }>).map(update => update.id))
  assert.equal(stored.knownIds.some((id: string) => currentIds.has(id)), false)

  const reloaded = createUpdateRadarRuntime(fixture.api, { now: fixture.now })
  const releaseFetches = fixture.pauseFetches()
  const startup = reloaded.start()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(reloaded.getState().updates, state.updates)
  assert.deepEqual(new Set(reloaded.getState().knownIds), new Set(state.knownIds))
  releaseFetches()
  await startup
})

test('the message budget drops whole old Claude Code versions before older items of other sources', () => {
  const change = (version: string, date: string, index: number) => ({
    id: `cc-${version}-${index}`, sourceId: 'claude-code', provider: 'anthropic', product: 'claude-code', category: 'developer-tool',
    changeType: 'fixed', title: `Fixed thing ${index} in ${version} ${'detail '.repeat(80)}`, summary: '', publishedAt: date, effectiveAt: null,
    version, subjects: [], replacement: null, sourceUrl: `https://github.com/anthropics/claude-code/releases/tag/${version}`, position: index,
  })
  const versions = [['v2.1.10', '2026-12-21'], ['v2.1.9', '2026-12-18'], ['v2.1.8', '2026-12-17'], ['v2.1.7', '2026-12-16']]
  const claudeCode = versions.flatMap(([version, date]) => Array.from({ length: 160 }, (_, index) => change(version, date, index)))
  const oldDeprecation = { ...packingSamples[2], id: 'old-deprecation', publishedAt: '2025-01-01' }
  const state = {
    sources: [{ id: 'claude-code', itemCount: 0 }, { id: 'openai-deprecations', itemCount: 0 }, { id: 'codex-resets', itemCount: 1 }],
    updates: [...claudeCode, oldDeprecation],
    knownIds: [],
  }
  const fitted = fitStateToMessageBudget(state)
  const fittedUpdates = fitted.updates as Array<{ id: string, sourceId: string, version?: string | null }>
  const keptVersions = [...new Set(fittedUpdates.filter(update => update.sourceId === 'claude-code').map(update => update.version))]
  assert.ok(keptVersions.length >= 1 && keptVersions.length < versions.length)
  assert.deepEqual(keptVersions, versions.slice(0, keptVersions.length).map(([version]) => version), 'the newest versions are kept')
  for (const version of keptVersions) {
    assert.equal(fittedUpdates.filter(update => update.version === version).length, 160, `${version} is kept whole`)
  }
  assert.equal(fittedUpdates.some(update => update.id === 'old-deprecation'), true)
  assert.ok(new TextEncoder().encode(JSON.stringify({ type: 'radar:state', state: storedStateFor(fitted) })).byteLength <= 230 * 1024)
})
