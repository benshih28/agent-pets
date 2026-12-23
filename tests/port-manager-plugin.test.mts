import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test from 'node:test'
import { parsePluginManifest } from '../electron/plugin-manifest.ts'
import {
  BACKOFF_MS,
  ENTRY_ID_TTL_MS,
  ERROR_BEHAVIOR,
  ERROR_COPY,
  FEED_BODY_MAX,
  FEED_DEDUPE_MAX,
  FEED_TITLE_MAX,
  LIST_CALLS_PER_MINUTE,
  LOCALES,
  OPERATION_ERRORS,
  PANEL_MIN_GAP_MS,
  PANEL_REFRESH_MS,
  TEXT,
  WORKER_POLL_SECONDS,
  callsPerMinute,
  createRefreshController,
  describeError,
  describeResult,
  entryKey,
  entrySignature,
  notificationFor,
  pickLocale,
  sortEntries,
} from '../port-manager/plugin/dist/core.js'
import plugin, { createPortWatcher } from '../port-manager/plugin/dist/main.js'

const pluginRoot = path.resolve('port-manager/plugin')
const typings = fs.readFileSync(path.resolve('docs/plugins/agent-pets-plugin.d.ts'), 'utf8')

interface Entry {
  id: string
  port: number
  bind: 'loopback' | 'all' | 'other'
  processName: string | null
  pid: number | null
  ownedByCurrentUser: boolean
  via: 'wsl' | 'container' | null
  startedAt: number | null
  knownService: string | null
}

const entry = (port: number, overrides: Partial<Entry> = {}): Entry => ({
  id: `id-${port}`, port, bind: 'loopback', processName: `node${port}`, pid: port, ownedByCurrentUser: true,
  via: null, startedAt: 1_700_000_000_000, knownService: null, ...overrides,
})
const snapshot = (entries: Entry[], capturedAt = 1_800_000_000_000) => ({ entries, truncated: false, capturedAt, platformSupport: 'stable' as const })
const coded = (code: string) => Object.assign(new Error(code), { code })

function rejectsFor(signature: string): string[] {
  const start = typings.indexOf(`    ${signature}`)
  assert.notEqual(start, -1, signature)
  const doc = typings.lastIndexOf('/**', start)
  const match = /Rejects: ([a-z_, ]+)/.exec(typings.slice(doc, start))
  assert.ok(match, `no Rejects line for ${signature}`)
  return match[1]!.split(',').map(code => code.trim()).filter(Boolean)
}

test('manifest is valid, keeps the id apart from the upstream example and declares no network or links', () => {
  const manifest = readManifest()
  const parsed = parsePluginManifest(manifest)
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.error)
  assert.equal(manifest.id, 'local-port-manager')
  assert.equal(manifest.version, '0.4.0')
  assert.deepEqual(Object.keys(manifest.permissions).sort(), ['localPorts', 'schedule', 'storage'])
  assert.equal(manifest.permissions.storage, true)
  assert.deepEqual(manifest.permissions.localPorts, { list: true, openInBrowser: true, terminate: true })
  assert.equal(manifest.permissions.schedule.minIntervalSec, WORKER_POLL_SECONDS)
  for (const extra of [{ network: { hosts: ['example.com'] } }, { links: { hosts: ['example.com'] } }]) {
    const widened = parsePluginManifest({ ...manifest, permissions: { ...manifest.permissions, ...extra } })
    assert.equal(widened.ok, false, JSON.stringify(extra))
  }
  for (const relative of ['dist/main.js', 'dist/core.js', 'ui/index.html', 'ui/panel.js', 'ui/panel.css']) {
    assert.ok(fs.statSync(path.join(pluginRoot, relative)).isFile(), relative)
  }
})

test('the shared list budget leaves room for the worker and the panel within the host limit', () => {
  const worker = callsPerMinute(WORKER_POLL_SECONDS * 1000)
  const panel = callsPerMinute(PANEL_MIN_GAP_MS)
  assert.ok(worker + panel <= LIST_CALLS_PER_MINUTE, `${worker} + ${panel}`)
  assert.ok(worker + callsPerMinute(PANEL_MIN_GAP_MS - 1) > LIST_CALLS_PER_MINUTE, 'the panel gap is the smallest that fits')
  assert.ok(PANEL_REFRESH_MS >= PANEL_MIN_GAP_MS)
  assert.ok(PANEL_REFRESH_MS < ENTRY_ID_TTL_MS, 'ids must be renewed before they expire')
  assert.match(typings, /At most 12 calls per minute per plugin/)
})

test('locale selection maps any Chinese tag to zh-TW, other tags to en-US and missing values to zh-TW', () => {
  assert.equal(pickLocale('zh-TW'), 'zh-TW')
  assert.equal(pickLocale('zh-Hant-HK'), 'zh-TW')
  assert.equal(pickLocale('ZH'), 'zh-TW')
  assert.equal(pickLocale('en-GB'), 'en-US')
  assert.equal(pickLocale('ja-JP'), 'en-US')
  assert.equal(pickLocale(undefined), 'zh-TW')
  assert.equal(pickLocale(''), 'zh-TW')
  assert.equal(core.resolveLocale('auto', 'en-US'), 'en-US')
  assert.equal(core.resolveLocale('auto', undefined), 'zh-TW')
  assert.equal(core.resolveLocale('zh-TW', 'en-US'), 'zh-TW')
  assert.equal(core.resolveLocale('en-US', 'zh-TW'), 'en-US')
  assert.equal(core.resolveLocale('fr-FR', 'en-US'), 'en-US')
})

test('every code the host can reject with has plain-language copy in both locales', () => {
  assert.deepEqual([...OPERATION_ERRORS.list].sort(), rejectsFor('list(): Promise<LocalPortSnapshot>').sort())
  assert.deepEqual([...OPERATION_ERRORS.openInBrowser].sort(), rejectsFor('openInBrowser(').sort())
  assert.deepEqual([...OPERATION_ERRORS.terminate].sort(), rejectsFor('terminate(').sort())
  assert.deepEqual([...OPERATION_ERRORS.storageGet].sort(), rejectsFor('get(key: string): Promise<{ found').sort())
  assert.deepEqual([...OPERATION_ERRORS.storageSet].sort(), rejectsFor('set(key: string').sort())
  for (const locale of LOCALES) {
    for (const [operation, codes] of Object.entries(OPERATION_ERRORS) as Array<[string, Iterable<string>]>) {
      for (const code of codes) {
        const message = describeError(operation, code, locale)
        assert.ok(message.length > 10, `${locale} ${operation}.${code}`)
        assert.doesNotMatch(message, /_/, `${locale} ${operation}.${code} leaks the raw code`)
      }
    }
  }
  assert.deepEqual(Object.keys(ERROR_COPY['zh-TW']).sort(), Object.keys(ERROR_COPY['en-US']).sort())
})

test('operation-specific copy wins, and an unknown code falls back to a generic message with the code', () => {
  assert.match(describeError('terminate', 'denied', 'zh-TW'), /連續取消了 3 次/)
  assert.match(describeError('openInBrowser', 'denied', 'zh-TW'), /再按一次/)
  assert.doesNotMatch(describeError('openInBrowser', 'denied', 'zh-TW'), /3 次/)
  assert.match(describeError('terminate', 'process_protected', 'zh-TW'), /不能從這裡結束/)
  assert.match(describeError('list', 'mystery_code', 'zh-TW'), /mystery_code/)
  assert.match(describeError('list', 'mystery_code', 'en-US'), /mystery_code/)
  assert.equal(describeError('list', 'disabled', 'fr-FR'), ERROR_COPY['zh-TW'].disabled)
})

test('terminate results have copy in both locales and unknown results do not show raw strings', () => {
  const results = /result: ('[a-z_]+'(?: \| '[a-z_]+')*)/.exec(typings)![1]!.split(' | ').map(value => value.slice(1, -1))
  assert.deepEqual(results.sort(), ['cancelled', 'gone', 'still_listening', 'terminated'])
  for (const locale of LOCALES) for (const result of results) assert.equal(describeResult(result, locale), TEXT[locale].results[result])
  assert.equal(describeResult('exploded', 'zh-TW'), TEXT['zh-TW'].unknownResult)
})

test('the notification is localised and stays within the feed limits for long lists and names', () => {
  const one = notificationFor([entry(5173)], 1, 'zh-TW')
  assert.equal(one.title, '有新的本機服務')
  assert.equal(one.body, 'node5173 :5173')
  const many = Array.from({ length: 30 }, (_, index) => entry(4000 + index, { processName: '漢'.repeat(64) }))
  for (const locale of LOCALES) {
    const item = notificationFor(many, 1_800_000_000_000, locale)
    assert.ok(Array.from(item.title).length <= FEED_TITLE_MAX)
    assert.ok(Array.from(item.body).length <= FEED_BODY_MAX)
    assert.ok(item.dedupeKey.length <= FEED_DEDUPE_MAX)
    assert.match(item.body, /\+26$/)
  }
  assert.equal(notificationFor(many, 1, 'zh-TW').title, '有 30 個新的本機服務')
  assert.equal(notificationFor(many, 1, 'en-US').title, '30 new local servers')
  assert.match(notificationFor([entry(1, { processName: 'a' }), entry(2, { processName: 'b' })], 1, 'zh-TW').body, /a :1、b :2/)
})

async function watcher(locale = 'zh-TW') {
  const queue: Array<Entry[] | Error> = []
  const notifications: Array<{ title: string; body: string; dedupeKey: string }> = []
  const warnings: string[] = []
  const poll = createPortWatcher({
    ports: { list: async () => { const next = queue.shift(); if (next instanceof Error) throw next; return snapshot(next ?? []) } },
    feed: { notify: async (item: { title: string; body: string; dedupeKey: string }) => { notifications.push(item); return { itemId: 'x', delivery: 'center' } } },
    log: { warn: async (message: string) => { warnings.push(message); return { logged: true } } },
    storage: undefined,
    badge: undefined,
    ui: undefined,
    systemLanguage: locale,
  }).poll
  return { poll, queue, notifications, warnings }
}

test('the worker baselines silently, then notifies once in the chosen locale about new owned ports', async () => {
  const { poll, queue, notifications } = await watcher('zh-TW')
  queue.push([entry(3000), entry(5432, { pid: null, ownedByCurrentUser: false, processName: null })],
    [entry(3000), entry(5173), entry(9999, { pid: null, ownedByCurrentUser: false, processName: null })], [entry(3000), entry(5173)])
  await poll()
  assert.equal(notifications.length, 0)
  await poll()
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0]!.title, '有新的本機服務')
  assert.equal(notifications[0]!.body, 'node5173 :5173')
  assert.equal('link' in notifications[0]!, false)
  await poll()
  assert.equal(notifications.length, 1)
})

test('quiet errors keep the baseline; unexpected errors are logged with the code; a throwing logger never escapes', async () => {
  const { poll, queue, notifications, warnings } = await watcher()
  queue.push([entry(3000)], coded('rate_limited'), coded('port_inventory_unavailable'), coded('disabled'), [entry(3000)], coded('boom'))
  for (let index = 0; index < 6; index += 1) await poll()
  assert.deepEqual([notifications.length, warnings], [0, ['ports.list failed: boom']])

  const throwing = createPortWatcher({
    ports: { list: async () => { throw coded('boom') } },
    feed: { notify: async () => ({}) },
    log: { warn: () => { throw coded('rate_limited') } },
    storage: undefined,
    badge: undefined,
    ui: undefined,
    systemLanguage: 'zh-TW',
  }).poll
  await throwing()
})

function activationApi(settings: unknown = {}) {
  const schedules: Array<{ seconds: number; cancelled: boolean }> = []
  const listeners: { settings?: (value: unknown) => void; command?: (id: string) => void; message?: (value: unknown) => void } = {}
  const posted: unknown[] = []
  const badges: unknown[] = []
  let calls = 0
  const api = {
    schedule: { every: (seconds: number) => { const entry = { seconds, cancelled: false }; schedules.push(entry); return () => { entry.cancelled = true } } },
    ports: { list: async () => { calls += 1; return snapshot([]) } },
    feed: { notify: async () => ({}) },
    log: { warn: async () => {} },
    storage: { get: async () => ({ found: false, value: null }) },
    badge: { set: async (value: unknown) => { badges.push(value); return { set: true } } },
    settings: {
      get: async () => { if (settings instanceof Error) throw settings; return settings },
      onChange: (callback: (value: unknown) => void) => { listeners.settings = callback; return () => {} },
    },
    commands: { onInvoke: (callback: (id: string) => void) => { listeners.command = callback; return () => {} } },
    ui: {
      postMessage: async (value: unknown) => { posted.push(value); return { delivered: true } },
      onMessage: (callback: (value: unknown) => void) => { listeners.message = callback; return () => {} },
    },
  }
  return { api, schedules, listeners, posted, badges, calls: () => calls }
}

test('activate schedules one poll at the configured interval and polls once', async () => {
  const { api, schedules, calls } = activationApi()
  await plugin.activate(api)
  assert.deepEqual(schedules.map(entry => entry.seconds), [60])
  assert.ok(60 >= WORKER_POLL_SECONDS)
  assert.equal(calls(), 1)
})

test('rows are keyed and sorted stably, and a fresh id alone is not a change', () => {
  const a = entry(3000)
  assert.equal(entrySignature(a), entrySignature({ ...a, id: 'other' }))
  assert.notEqual(entrySignature(a), entrySignature({ ...a, bind: 'all' }))
  assert.equal(entryKey(entry(80, { pid: null })), '-:80:loopback')
  assert.notEqual(entryKey(entry(80, { bind: 'all' })), entryKey(entry(80)))
  assert.deepEqual(sortEntries([entry(8080), entry(80, { pid: 9 }), entry(80, { pid: 2 })]).map(item => `${item.port}/${item.pid}`), ['80/2', '80/9', '8080/8080'])
})

function fakeClock() {
  let now = 1_000_000
  let nextId = 1
  const timers = new Map<number, { at: number; callback: () => void }>()
  return {
    now: () => now,
    setTimer: (callback: () => void, delayMs: number) => { const id = nextId++; timers.set(id, { at: now + delayMs, callback }); return id },
    clearTimer: (id: number) => { timers.delete(id) },
    pending: () => [...timers.values()].map(timer => timer.at - now).sort((a, b) => a - b),
    async advance(ms: number) {
      const target = now + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = due[1].at
        due[1].callback()
        for (let index = 0; index < 5; index += 1) await Promise.resolve()
      }
      now = target
    },
  }
}

function controllerHarness(results: Array<unknown>) {
  const clock = fakeClock()
  const calls: number[] = []
  const snapshots: unknown[] = []
  const errors: Array<[string, number | null]> = []
  let hidden = false
  const controller = createRefreshController({
    list: async () => {
      calls.push(clock.now())
      const next = results.shift()
      if (next instanceof Error) throw next
      return next ?? snapshot([])
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    isHidden: () => hidden,
    onSnapshot: (value: unknown) => { snapshots.push(value) },
    onError: (code: string, retry: number | null) => { errors.push([code, retry]) },
    onBusy: () => {},
  })
  return { clock, calls, snapshots, errors, controller, hide: (value: boolean) => { hidden = value } }
}

test('the panel refreshes on its own every interval and never closer than the minimum gap', async () => {
  const { clock, calls, controller } = controllerHarness([])
  await controller.refresh()
  await clock.advance(60_000)
  const gaps = calls.slice(1).map((at, index) => at - calls[index]!)
  assert.ok(gaps.every(gap => gap === PANEL_REFRESH_MS), String(gaps))
  assert.ok(calls.length <= callsPerMinute(PANEL_MIN_GAP_MS))

  await controller.refresh({ manual: true })
  await controller.refresh({ manual: true })
  await clock.advance(PANEL_MIN_GAP_MS)
  const all = calls.slice(1).map((at, index) => at - calls[index]!)
  assert.ok(all.every(gap => gap >= PANEL_MIN_GAP_MS), String(all))
})

test('a manual refresh inside the gap is deferred to the end of the gap, not dropped', async () => {
  const { clock, calls, controller } = controllerHarness([])
  await controller.refresh()
  await clock.advance(2_000)
  await controller.refresh({ manual: true })
  assert.equal(calls.length, 1)
  assert.deepEqual(clock.pending(), [PANEL_MIN_GAP_MS - 2_000])
  await clock.advance(PANEL_MIN_GAP_MS - 2_000)
  assert.equal(calls.length, 2)
})

test('concurrent refreshes share one request', async () => {
  const { calls, controller } = controllerHarness([])
  await Promise.all([controller.refresh(), controller.refresh(), controller.refresh({ manual: true })])
  assert.equal(calls.length, 1)
})

test('rate_limited and inventory failures back off and keep refreshing; success resets the backoff', async () => {
  const { clock, calls, errors, controller } = controllerHarness([coded('rate_limited'), coded('rate_limited'), coded('port_inventory_unavailable'), coded('rate_limited'), snapshot([]), coded('rate_limited')])
  await controller.refresh()
  for (let index = 0; index < 5; index += 1) await clock.advance(BACKOFF_MS.at(-1)!)
  assert.deepEqual(errors.slice(0, 4), [['rate_limited', BACKOFF_MS[0]], ['rate_limited', BACKOFF_MS[1]], ['port_inventory_unavailable', BACKOFF_MS[2]], ['rate_limited', BACKOFF_MS[2]]])
  assert.deepEqual(errors[4], ['rate_limited', BACKOFF_MS[0]])
  assert.ok(calls.length >= 6)
})

test('permission and disabled errors stop automatic refresh until the user asks again', async () => {
  for (const code of Object.keys(ERROR_BEHAVIOR).filter(key => ERROR_BEHAVIOR[key] === 'stop')) {
    const { clock, calls, errors, controller } = controllerHarness([coded(code)])
    await controller.refresh()
    assert.deepEqual(errors, [[code, null]])
    assert.equal(controller.isStopped(), true)
    await clock.advance(5 * 60_000)
    assert.equal(calls.length, 1)
    await controller.refresh({ manual: true })
    assert.equal(calls.length, 2)
    assert.equal(controller.isStopped(), false)
  }
})

test('other errors are shown and retried at the normal interval', async () => {
  const { clock, calls, errors, controller } = controllerHarness([coded('invalid_request')])
  await controller.refresh()
  assert.deepEqual(errors, [['invalid_request', PANEL_REFRESH_MS]])
  await clock.advance(PANEL_REFRESH_MS)
  assert.equal(calls.length, 2)
})

test('a hidden panel schedules nothing and refreshes once when shown again', async () => {
  const { clock, calls, controller, hide } = controllerHarness([])
  await controller.refresh()
  hide(true)
  controller.visibilityChanged()
  await clock.advance(5 * 60_000)
  assert.equal(calls.length, 1)
  hide(false)
  controller.visibilityChanged()
  await clock.advance(0)
  assert.equal(calls.length, 2)
  controller.dispose()
  await clock.advance(5 * 60_000)
  assert.equal(calls.length, 2)
})

test('the panel renders host data only through DOM text APIs and uses the shared core', () => {
  const ui = ['ui/index.html', 'ui/panel.js', 'ui/panel.css', 'dist/core.js', 'dist/main.js']
    .map(relative => fs.readFileSync(path.join(pluginRoot, relative), 'utf8')).join('\n')
  assert.doesNotMatch(ui, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|backdrop-filter/)
  const panel = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  assert.match(panel, /from '\.\.\/dist\/core\.js'/)
  assert.match(panel, /textContent/)
  assert.doesNotMatch(panel, /api\.ports\.(openInBrowser|terminate)\(entry\.id/, 'buttons must read the latest id, not the one captured at render time')
  for (const relative of ['ui/panel.js', 'dist/main.js']) {
    const source = fs.readFileSync(path.join(pluginRoot, relative), 'utf8')
    assert.doesNotMatch(source, /\.(bind|via|knownService)\s*[!=]==/, `${relative} must use the shared predicates in core.js`)
  }
})

test('long process names shrink with an ellipsis instead of pushing the controls out', () => {
  const css = fs.readFileSync(path.join(pluginRoot, 'ui/panel.css'), 'utf8')
  const nameRule = /\.name\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
  for (const declaration of ['min-width: 0', 'text-overflow: ellipsis', 'white-space: nowrap', 'overflow: hidden']) assert.ok(nameRule.includes(declaration), declaration)
  assert.match(css, /:focus-visible/)
})

const core = await import('../port-manager/plugin/dist/core.js')
const { sanitizePrefs, serializePrefs, defaultPrefs, organize, addRule, removeRules, ruleKey, rulesFor, entryRuleKeys, createPrefsWriter,
  MAX_PINS, MAX_IGNORES, PREFS_MAX_BYTES, PREFS_SCHEMA_VERSION, MAX_COLLAPSED, MAX_GROUP_ID, toggleCollapsed } = core

const flatPrefs = () => ({ ...defaultPrefs(), view: { ...defaultPrefs().view, groupBy: 'none' } })
const prefsWith = (overrides: Record<string, unknown> = {}) => ({ ...flatPrefs(), ...overrides })

test('prefs: missing data gives defaults; a newer schema is read-only; a wrong version or shape is repaired', () => {
  assert.deepEqual(sanitizePrefs(undefined), { prefs: defaultPrefs(), dropped: 0, readOnly: false })
  assert.deepEqual(sanitizePrefs('nope'), { prefs: defaultPrefs(), dropped: 1, readOnly: false })
  assert.deepEqual(sanitizePrefs([]), { prefs: defaultPrefs(), dropped: 1, readOnly: false })
  assert.deepEqual(sanitizePrefs({ schemaVersion: PREFS_SCHEMA_VERSION + 1, pins: [{ kind: 'port', port: 1 }] }), { prefs: defaultPrefs(), dropped: 0, readOnly: true })
  assert.equal(sanitizePrefs({ schemaVersion: '1', pins: [{ kind: 'port', port: 1 }] }).prefs.pins.length, 0)
  assert.equal(sanitizePrefs({ pins: [] }).dropped, 1)
})

test('prefs: invalid, duplicate and excess rules are dropped and counted; valid ones are kept', () => {
  const name64 = 'n'.repeat(64)
  const raw = {
    schemaVersion: 1,
    pins: [
      { kind: 'port', port: 3000 }, { kind: 'port', port: 3000 }, { kind: 'port', port: 0 }, { kind: 'port', port: 65536 }, { kind: 'port', port: 3.5 },
      { kind: 'process', name: 'Node.EXE' }, { kind: 'process', name: 'node' }, { kind: 'process', name: '' }, { kind: 'process', name: `${name64}x` },
      { kind: 'process', name: 'a\u0007b' }, { kind: 'processPort', name: name64, port: 80 }, { kind: 'processPort', name: 'x' }, { kind: 'shell', cmd: 'rm' }, null, 'x',
    ],
    ignores: Array.from({ length: MAX_IGNORES + 5 }, (_, index) => ({ kind: 'port', port: index + 1 })),
    view: { mine: true, lan: 'yes', groupBy: 'process', extra: 1 },
  }
  const { prefs, dropped } = sanitizePrefs(raw)
  assert.deepEqual(prefs.pins, [{ kind: 'port', port: 3000 }, { kind: 'process', name: 'Node.EXE' }, { kind: 'processPort', name: name64, port: 80 }])
  assert.equal(prefs.ignores.length, MAX_IGNORES)
  assert.deepEqual(prefs.view, { mine: true, lan: false, openable: false, hideForwarded: false, groupBy: 'process', collapsed: [] })
  assert.equal(dropped, 12 + 5 + 1)
})

test('prefs: __proto__ and extra keys in stored JSON never reach the result or Object.prototype', () => {
  const raw = JSON.parse('{"schemaVersion":1,"__proto__":{"polluted":true},"pins":[{"kind":"port","port":1,"__proto__":{"polluted":true}}],"view":{"__proto__":{"groupBy":"status"}}}')
  const { prefs } = sanitizePrefs(raw)
  assert.deepEqual(prefs.pins, [{ kind: 'port', port: 1 }])
  assert.equal(prefs.view.groupBy, 'process')
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
  assert.equal(Object.getPrototypeOf(prefs.pins[0]), Object.prototype)
})

test('prefs: a round trip is lossless and the largest allowed prefs fit the byte budget', () => {
  const full = prefsWith({
    pins: Array.from({ length: MAX_PINS }, (_, index) => ({ kind: 'processPort', name: '漢'.repeat(64), port: 1000 + index })),
    ignores: Array.from({ length: MAX_IGNORES }, (_, index) => ({ kind: 'processPort', name: '漢'.repeat(64), port: 20000 + index })),
    view: { ...defaultPrefs().view, collapsed: Array.from({ length: MAX_COLLAPSED }, (_, index) => `${index}`.padEnd(MAX_GROUP_ID, '😀')) },
  })
  const { value, bytes } = serializePrefs(full)
  assert.ok(bytes <= PREFS_MAX_BYTES, String(bytes))
  assert.deepEqual(sanitizePrefs(value), { prefs: full, dropped: 0, readOnly: false })
})

test('prefs: collapsed groups keep only valid, unique ids up to the cap', () => {
  const tooLong = 'x'.repeat(MAX_GROUP_ID + 1)
  const ids = Array.from({ length: MAX_COLLAPSED + 2 }, (_, index) => `process:p${index}`)
  const { prefs, dropped } = sanitizePrefs({ schemaVersion: 1, pins: [], ignores: [], view: { collapsed: ['pinned', 'pinned', '', 7, tooLong, 'a\u0000b', ...ids] } })
  assert.deepEqual(prefs.view.collapsed, ids.slice(-MAX_COLLAPSED))
  assert.equal(dropped, 24 - MAX_COLLAPSED)
  assert.equal(sanitizePrefs({ schemaVersion: 1, view: { collapsed: 'pinned' } }).dropped, 1)
})

test('prefs: toggling a group collapses and expands it, drops the oldest past the cap, and skips ids that cannot be stored', () => {
  let prefs = defaultPrefs()
  prefs = toggleCollapsed(prefs, 'pinned')
  assert.deepEqual(prefs.view.collapsed, ['pinned'])
  prefs = toggleCollapsed(prefs, 'pinned')
  assert.deepEqual(prefs.view.collapsed, [])
  for (let index = 0; index <= MAX_COLLAPSED; index += 1) prefs = toggleCollapsed(prefs, `g${index}`)
  assert.equal(prefs.view.collapsed.length, MAX_COLLAPSED)
  assert.equal(prefs.view.collapsed[0], 'g1')
  const before = prefs.view.collapsed
  assert.equal(toggleCollapsed(prefs, 'y'.repeat(MAX_GROUP_ID + 1)).view.collapsed, before)
})

test('rules: names match case-insensitively without .exe; nameless entries only offer a port rule', () => {
  assert.equal(ruleKey({ kind: 'process', name: 'Docker Desktop.exe' }), ruleKey({ kind: 'process', name: 'docker desktop' }))
  assert.deepEqual(entryRuleKeys(entry(80, { processName: 'Node.exe' })), ['port:80', 'process:node', 'processPort:node:80'])
  assert.deepEqual(rulesFor(entry(80, { processName: null, pid: null })), [{ kind: 'port', port: 80 }])
  assert.deepEqual(entryRuleKeys(entry(80, { processName: null })), ['port:80'])
})

test('rules: adding is idempotent and capped; removing by key only drops the named rules', () => {
  let prefs = prefsWith()
  prefs = addRule(prefs, 'pins', { kind: 'port', port: 1 }).prefs
  assert.equal(addRule(prefs, 'pins', { kind: 'port', port: 1 }).added, false)
  const full = prefsWith({ pins: Array.from({ length: MAX_PINS }, (_, index) => ({ kind: 'port', port: index + 1 })) })
  assert.deepEqual([addRule(full, 'pins', { kind: 'port', port: 999 }).full, addRule(full, 'pins', { kind: 'port', port: 999 }).prefs], [true, full])
  const two = addRule(prefs, 'pins', { kind: 'process', name: 'node' }).prefs
  assert.deepEqual(removeRules(two, 'pins', ['port:1']).pins, [{ kind: 'process', name: 'node' }])
  assert.equal(prefs.pins.length, 1, 'inputs are not mutated')
})

const view = (overrides: Record<string, unknown>) => ({ ...flatPrefs().view, ...overrides })
const flat = (result: { groups: Array<{ id: string; items: Array<{ type: string; key: string }> }> }) =>
  result.groups.map(group => `${group.id}[${group.items.map(item => item.key).join(',')}]`).join(' ')

test('organize: ignore wins over pin, pinned rows go first, and counts reflect what is hidden', () => {
  const list = [entry(3000), entry(5173, { processName: 'vite' }), entry(8080)]
  const prefs = prefsWith({ pins: [{ kind: 'port', port: 5173 }, { kind: 'port', port: 8080 }], ignores: [{ kind: 'process', name: 'node8080' }] })
  const result = organize(list, prefs, '', 'zh-TW')
  assert.equal(flat(result), 'pinned[5173:5173:loopback] all[3000:3000:loopback]')
  assert.deepEqual([result.shown, result.total, result.ignored], [2, 3, 1])
})

test('organize: pinned rows ignore filters but not search; others obey every filter', () => {
  const list = [entry(3000), entry(4000, { bind: 'all' }), entry(5000, { ownedByCurrentUser: false, pid: null, processName: null }), entry(6000, { via: 'container' })]
  const prefs = prefsWith({ pins: [{ kind: 'port', port: 5000 }], view: view({ mine: true, lan: true }) })
  assert.equal(flat(organize(list, prefs, '', 'zh-TW')), 'pinned[-:5000:loopback] all[4000:4000:all]')
  assert.equal(flat(organize(list, prefsWith({ view: view({ hideForwarded: true }) }), '', 'zh-TW')).includes('6000'), false)
  assert.equal(flat(organize(list, prefsWith({ view: view({ openable: true }) }), '', 'zh-TW')), 'all[3000:3000:loopback,4000:4000:all,6000:6000:loopback]')
  assert.equal(flat(organize(list, prefs, '400', 'zh-TW')), 'all[4000:4000:all]')
  assert.equal(flat(organize(list, prefsWith(), 'NODE6', 'zh-TW')), 'all[6000:6000:loopback]')
  assert.equal(organize(list, prefsWith(), 'zzz', 'zh-TW').groups.length, 0)
})

test('organize: a pin with nothing running shows one "not running" row; a running but ignored pin does not', () => {
  const prefs = prefsWith({
    pins: [{ kind: 'port', port: 9999 }, { kind: 'processPort', name: 'postgres', port: 5432 }, { kind: 'port', port: 3000 }],
    ignores: [{ kind: 'port', port: 3000 }],
  })
  const result = organize([entry(3000)], prefs, '', 'zh-TW')
  assert.equal(flat(result), 'pinned[absent:port:9999,absent:processPort:postgres:5432]')
  assert.equal(result.shown, 0)
  assert.equal(flat(organize([entry(3000)], prefs, 'postgres', 'zh-TW')), 'pinned[absent:processPort:postgres:5432]')
})

test('organize: a stopped pin covered by any ignore rule shows no "not running" row, matching the badge and alerts', () => {
  const pins = [{ kind: 'port', port: 3000 }, { kind: 'process', name: 'Vite' }, { kind: 'processPort', name: 'postgres', port: 5432 }, { kind: 'port', port: 9999 }]
  for (const ignore of [{ kind: 'port', port: 3000 }, { kind: 'process', name: 'vite.exe' }, { kind: 'process', name: 'postgres' }, { kind: 'port', port: 5432 }]) {
    const prefs = prefsWith({ pins, ignores: [ignore] })
    const absent = organize([], prefs, '', 'zh-TW').groups.flatMap(group => group.items).map(item => item.key)
    const stopped = core.stoppedPins(pins, core.runningPinKeys([], pins), new Set([ruleKey(ignore)])).map((rule: object) => `absent:${ruleKey(rule)}`)
    assert.deepEqual(absent, stopped, JSON.stringify(ignore))
    assert.equal(absent.length, pins.length - 1, JSON.stringify(ignore))
  }
})

test('rules: a stopped pin is ignored exactly when the running service it names would be', () => {
  const ignores = [[{ kind: 'port', port: 5432 }], [{ kind: 'process', name: 'POSTGRES.exe' }], [{ kind: 'processPort', name: 'postgres', port: 5432 }],
    [{ kind: 'processPort', name: 'postgres', port: 5433 }], [{ kind: 'process', name: 'node' }]]
  const service = entry(5432, { processName: 'postgres' })
  for (const list of ignores) {
    const keys = new Set(list.map(ruleKey))
    assert.equal(core.ruleIgnored({ kind: 'processPort', name: 'postgres', port: 5432 }, keys), core.isIgnored(service, keys), JSON.stringify(list))
  }
})

test('LAN: the filter lists every server open to the network, the badge counts only the user\'s own', () => {
  const entries = [
    entry(3000, { bind: 'all' }), entry(5000, { bind: 'all', ownedByCurrentUser: false, pid: null, processName: null }),
    entry(6000, { bind: 'all', via: 'container' }), entry(7000, { bind: 'all', knownService: 'airplay-receiver' }), entry(8000),
  ]
  const filtered = organize(entries, prefsWith({ view: view({ lan: true }) }), '', 'zh-TW')
  assert.deepEqual(filtered.groups.flatMap(group => group.items).map(item => item.entry.port), [3000, 5000, 6000, 7000])
  assert.deepEqual(entries.filter(core.isLanReachable).map(item => item.port), [3000, 5000, 6000, 7000])
  assert.deepEqual(entries.filter(core.isOwnLanService).map(item => item.port), [3000])
  assert.equal(core.lanCount(entries, new Set()), 1)
})

test('organize: grouping by program and by status', () => {
  const list = [entry(1, { processName: 'vite' }), entry(2, { processName: 'node' }), entry(3, { processName: 'Node' }), entry(4, { processName: null, pid: null, ownedByCurrentUser: false, bind: 'all' })]
  const byProcess = organize(list, prefsWith({ view: view({ groupBy: 'process' }) }), '', 'en-US')
  assert.deepEqual(byProcess.groups.map(group => [group.title, group.items.length]), [['node', 2], ['vite', 1], ['System and other users', 1]])
  const byStatus = organize(list, prefsWith({ view: view({ groupBy: 'status' }) }), '', 'en-US')
  assert.deepEqual(byStatus.groups.map(group => [group.id, group.items.length]), [['lan', 1], ['other', 3]])
})

test('organize: by default ports are grouped by program and system, forwarded and other users\' ports share one collapsed group at the end', () => {
  assert.equal(defaultPrefs().view.groupBy, 'process')
  const list = [
    entry(1, { processName: 'node' }), entry(2, { processName: null, pid: null, ownedByCurrentUser: false }),
    entry(3, { processName: 'com.docker.backend', via: 'container' }), entry(4, { processName: 'ControlCenter', knownService: 'airplay-receiver' }),
  ]
  const result = organize(list, { ...defaultPrefs(), pins: [{ kind: 'port', port: 4 }] }, '', 'en-US')
  assert.deepEqual(result.groups.map(group => [group.id, group.items.map((item: { key: string }) => item.key.split(':')[1])]), [['pinned', ['4']], ['process:node', ['1']], ['system', ['2', '3']]])
  assert.equal(core.isGroupCollapsed(defaultPrefs(), 'system'), true)
  assert.equal(core.isGroupCollapsed(defaultPrefs(), 'pinned'), false)
  const expanded = toggleCollapsed(defaultPrefs(), 'system')
  assert.equal(core.isGroupCollapsed(expanded, 'system'), false)
  assert.equal(core.isGroupCollapsed(toggleCollapsed(expanded, 'system'), 'system'), true)
})

test('organize handles the 512-entry maximum with the maximum rule counts in linear time', () => {
  const list = Array.from({ length: 512 }, (_, index) => entry(10000 + index, { processName: `p${index % 40}` }))
  const prefs = prefsWith({
    pins: Array.from({ length: MAX_PINS }, (_, index) => ({ kind: 'port', port: 10000 + index })),
    ignores: Array.from({ length: MAX_IGNORES }, (_, index) => ({ kind: 'processPort', name: `p${index % 40}`, port: 10100 + index })),
  })
  const started = performance.now()
  for (let index = 0; index < 20; index += 1) organize(list, prefs, 'p', 'zh-TW')
  assert.ok((performance.now() - started) / 20 < 20, 'one pass should take well under 20 ms')
})

test('writer: rapid saves coalesce to the last value and run one at a time', async () => {
  const writes: unknown[] = []
  let release: () => void = () => {}
  let active = 0
  let maxActive = 0
  const writer = createPrefsWriter({
    write: async (value: unknown) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      writes.push(value)
      await new Promise<void>(resolve => { release = resolve })
      active -= 1
    },
    onError: () => assert.fail('no error expected'),
  })
  void writer.save('a')
  void writer.save('b')
  void writer.save('c')
  await Promise.resolve()
  release()
  await new Promise(resolve => setTimeout(resolve, 0))
  release()
  await writer.idle()
  assert.deepEqual(writes, ['a', 'c'])
  assert.equal(maxActive, 1)
})

test('writer: a failed write reports the last saved prefs so the panel can roll back', async () => {
  const errors: Array<[string, unknown]> = []
  let fail = false
  const writer = createPrefsWriter({
    write: async () => { if (fail) throw coded('too_large') },
    onError: (code: string, saved: unknown) => { errors.push([code, saved]) },
  })
  writer.baseline('base')
  await writer.save('one')
  fail = true
  await writer.save('two')
  assert.deepEqual(errors, [['too_large', 'one']])
  fail = false
  await writer.save('three')
  assert.equal(errors.length, 1)
})

async function storageWatcher(stored: Array<unknown>) {
  const queue: Array<Entry[]> = []
  const notifications: Array<{ body: string }> = []
  const warnings: string[] = []
  const poll = createPortWatcher({
    ports: { list: async () => snapshot(queue.shift() ?? []) },
    feed: { notify: async (item: { body: string }) => { notifications.push(item); return {} } },
    log: { warn: async (message: string) => { warnings.push(message) } },
    storage: {
      get: async () => {
        const next = stored.length > 1 ? stored.shift() : stored[0]
        if (next instanceof Error) throw next
        return next === undefined ? { found: false, value: null } : { found: true, value: next }
      },
    },
    badge: undefined,
    ui: undefined,
    systemLanguage: 'zh-TW',
  }).poll
  return { poll, queue, notifications, warnings }
}

test('worker: ignored services never notify, and un-ignoring a running service does not notify late', async () => {
  const ignoring = { schemaVersion: 1, pins: [], ignores: [{ kind: 'process', name: 'NODE5173.exe' }], view: {} }
  const { poll, queue, notifications } = await storageWatcher([ignoring, ignoring, { schemaVersion: 1, pins: [], ignores: [] }])
  queue.push([entry(3000)], [entry(3000), entry(5173), entry(8080)], [entry(3000), entry(5173), entry(8080)])
  await poll()
  await poll()
  assert.deepEqual(notifications.map(item => item.body), ['node8080 :8080'])
  await poll()
  assert.equal(notifications.length, 1)
})

test('worker: a storage failure keeps the last rules and polling continues', async () => {
  const ignoring = { schemaVersion: 1, pins: [], ignores: [{ kind: 'port', port: 5173 }], view: {} }
  const { poll, queue, notifications, warnings } = await storageWatcher([ignoring, coded('disabled'), coded('boom')])
  queue.push([], [entry(5173)], [entry(5173), entry(6000)])
  await poll()
  await poll()
  await poll()
  assert.deepEqual(notifications.map(item => item.body), ['node6000 :6000'])
  assert.deepEqual(warnings, ['storage.get failed: boom'])
})

test('the panel never writes before a successful read and blocks writes for a newer schema', () => {
  const panel = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  assert.match(panel, /writeBlockedMessage = describeError\('storageGet'/)
  assert.match(panel, /if \(result\.readOnly\) writeBlockedMessage = copy\.readOnly/)
  assert.match(panel, /if \(writeBlockedMessage !== null\) \{/)
  assert.match(panel, /bytes > PREFS_MAX_BYTES/)
})

test('every organize string exists in both locales', () => {
  const zh = TEXT['zh-TW'].organize as Record<string, unknown>
  const en = TEXT['en-US'].organize as Record<string, unknown>
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const key of Object.keys(zh)) assert.equal(typeof zh[key], typeof en[key], key)
})

test('updating from 0.1.0 adds only the storage unit and needs no extra acknowledgement', async () => {
  const { grantedPermissionUnits } = await import('#shared/utils/plugin-permission-units.ts')
  const { installAcknowledgementReasons } = await import('../src/utils/plugin-permissions.ts')
  const current = parsePluginManifest(JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8')))
  assert.ok(current.ok)
  const { storage: _storage, ...phase1Permissions } = current.manifest.permissions
  const previous = { ...current.manifest, permissions: phase1Permissions }
  const granted = grantedPermissionUnits(previous)
  const addedPermissions = grantedPermissionUnits(current.manifest).filter(unit => !granted.includes(unit))
  assert.deepEqual(addedPermissions, ['storage'])
  const plan = { kind: 'update', signatureChange: 'unchanged', requiresSignatureConfirmation: false, addedPermissions, requiresReconsent: true } as const
  assert.deepEqual(installAcknowledgementReasons(plan), [])
})

const { SETTINGS, COMMANDS, SNOOZE_MS, BADGE_TEXT_MAX, sanitizeSettings, defaultSettings, badgeFor, formatCount, stoppedNotificationFor } = core

type Localized = Record<string, string>
type ManifestJson = {
  id: string
  version: string
  name: Localized
  permissions: { localPorts: Record<string, boolean>, schedule: { minIntervalSec: number }, storage: boolean } & Record<string, unknown>
  contributes: {
    settings: { properties: Record<string, Record<string, unknown>> }
    commands: Array<{ id: string, title: Localized }>
    tray: { commands: string[] }
    badge: boolean
  } & Record<string, unknown>
} & Record<string, unknown>

function readManifest() {
  return JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8')) as ManifestJson
}

test('settings in plugin.json match the SETTINGS table and every title fits the form', () => {
  assert.equal(SETTINGS.pollSeconds.minimum, WORKER_POLL_SECONDS)
  assert.equal(readManifest().permissions.schedule.minIntervalSec, SETTINGS.pollSeconds.minimum)
  const properties = readManifest().contributes.settings.properties as Record<string, Record<string, unknown>>
  assert.deepEqual(Object.keys(properties).sort(), Object.keys(SETTINGS).sort())
  for (const [key, definition] of Object.entries(SETTINGS) as Array<[string, Record<string, unknown>]>) {
    const { title, ...shape } = properties[key]!
    assert.deepEqual(shape, { ...definition, ...(definition.enum ? { enum: [...(definition.enum as string[])] } : {}) }, key)
    for (const locale of LOCALES) {
      const value = (title as Record<string, string>)[locale]
      assert.ok(value && Array.from(value).length <= 48, `${key} ${locale}`)
    }
  }
})

test('commands and tray reference each other, titles fit 32 characters, and the badge is declared', () => {
  const { contributes } = readManifest()
  assert.deepEqual(contributes.commands.map(command => command.id), [COMMANDS.snooze, COMMANDS.resume])
  assert.deepEqual(contributes.tray.commands, [COMMANDS.snooze, COMMANDS.resume])
  for (const command of contributes.commands) for (const locale of LOCALES) assert.ok(Array.from(command.title[locale] ?? '').length <= 32)
  assert.equal(contributes.badge, true)
  const parsed = parsePluginManifest(readManifest())
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.error)
})

test('updating from 0.2.0 adds only the new contributions and needs no extra acknowledgement', async () => {
  const { grantedPermissionUnits } = await import('#shared/utils/plugin-permission-units.ts')
  const { installAcknowledgementReasons } = await import('../src/utils/plugin-permissions.ts')
  const current = parsePluginManifest(readManifest())
  assert.ok(current.ok)
  const { settings: _s, commands: _c, tray: _t, badge: _b, ...phase2Contributes } = current.manifest.contributes
  const granted = grantedPermissionUnits({ ...current.manifest, contributes: phase2Contributes })
  const addedPermissions = grantedPermissionUnits(current.manifest).filter(unit => !granted.includes(unit))
  assert.ok(addedPermissions.length > 0)
  assert.ok(addedPermissions.every(unit => unit.startsWith('contributes:')), JSON.stringify(addedPermissions))
  const plan = { kind: 'update', signatureChange: 'unchanged', requiresSignatureConfirmation: false, addedPermissions, requiresReconsent: true } as const
  assert.deepEqual(installAcknowledgementReasons(plan), [])
})

test('settings: valid values pass, wrong types and out-of-range values fall back to defaults', () => {
  assert.deepEqual(sanitizeSettings(undefined), { settings: defaultSettings(), invalid: 0 })
  assert.deepEqual(sanitizeSettings('x').settings, defaultSettings())
  const { settings, invalid } = sanitizeSettings({
    language: 'en-US', pollSeconds: 90.4, notifyNewServices: false, notifyPinnedStopped: 'yes', badgePinnedStopped: false, badgeLan: true, extra: 1,
  })
  assert.deepEqual(settings, { language: 'en-US', pollSeconds: 90, notifyNewServices: false, notifyPinnedStopped: true, badgePinnedStopped: false, badgeLan: true })
  assert.equal(invalid, 1)
  for (const pollSeconds of [29, 601, Number.NaN, Infinity, '60']) assert.equal(sanitizeSettings({ pollSeconds }).settings.pollSeconds, 60, String(pollSeconds))
  assert.equal(sanitizeSettings({ language: 'fr' }).settings.language, 'auto')
  assert.deepEqual(OPERATION_ERRORS.settingsGet.slice().sort(), rejectsFor('get(): Promise<PluginSettings>').sort())
})

test('badge text fits six characters for any count in both locales, and stopped pins win over LAN', () => {
  assert.equal(formatCount(9), '9')
  assert.equal(formatCount(10), '9+')
  const all = { ...defaultSettings(), badgePinnedStopped: true, badgeLan: true }
  for (const locale of LOCALES) {
    for (const count of [1, 9, 10, 99, 999]) {
      for (const counts of [{ stopped: count, lan: 0 }, { stopped: 0, lan: count }]) {
        const badge = badgeFor(counts, all, locale)
        assert.ok(badge && Array.from(badge.text).length <= BADGE_TEXT_MAX, `${locale} ${JSON.stringify(counts)} ${badge?.text}`)
      }
    }
  }
  assert.deepEqual(badgeFor({ stopped: 2, lan: 3 }, all, 'zh-TW'), { text: '停 2', tone: 'warning' })
  assert.deepEqual(badgeFor({ stopped: 0, lan: 3 }, all, 'en-US'), { text: 'LAN 3', tone: 'warning' })
  assert.equal(badgeFor({ stopped: 2, lan: 3 }, { ...all, badgePinnedStopped: false, badgeLan: false }, 'zh-TW'), null)
  assert.equal(badgeFor({ stopped: 0, lan: 0 }, all, 'zh-TW'), null)
})

test('the pinned-stopped notification is localised and stays within the feed limits', () => {
  const rules = Array.from({ length: 12 }, (_, index) => ({ kind: 'processPort', name: '漢'.repeat(64), port: 3000 + index }))
  for (const locale of LOCALES) {
    const item = stoppedNotificationFor(rules, 1, locale)
    assert.ok(Array.from(item.title).length <= FEED_TITLE_MAX && Array.from(item.body).length <= FEED_BODY_MAX)
    assert.match(item.body, /\+8$/)
    assert.notEqual(item.dedupeKey, notificationFor([entry(1)], 1, locale).dedupeKey)
  }
  assert.deepEqual(stoppedNotificationFor([{ kind: 'port', port: 3000 }], 1, 'zh-TW').title, '釘選的服務停止了')
})

function phase3Watcher(options: { prefs?: unknown; settings?: Record<string, unknown> } = {}) {
  const queue: Entry[][] = []
  const notifications: Array<{ title: string; body: string }> = []
  const badges: unknown[] = []
  const posted: unknown[] = []
  let badgeFailures = 0
  let now = 1_000_000
  let prefs = options.prefs
  const watcher = createPortWatcher({
    ports: { list: async () => snapshot(queue.shift() ?? []) },
    feed: { notify: async (item: { title: string; body: string }) => { notifications.push(item); return {} } },
    log: { warn: async () => {} },
    storage: { get: async () => (prefs === undefined ? { found: false, value: null } : { found: true, value: prefs }) },
    badge: { set: async (value: unknown) => { if (badgeFailures > 0) { badgeFailures -= 1; throw coded('rate_limited') } badges.push(value); return { set: true } } },
    ui: { postMessage: async (value: unknown) => { posted.push(value); return { delivered: false } } },
    now: () => now,
    systemLanguage: 'zh-TW',
  })
  return {
    watcher, queue, notifications, badges, posted,
    setPrefs: (value: unknown) => { prefs = value },
    advance: (ms: number) => { now += ms },
    failBadge: (count: number) => { badgeFailures = count },
  }
}
const pinPrefs = (pins: unknown[], ignores: unknown[] = []) => ({ schemaVersion: 1, pins, ignores, view: {} })

test('a pinned service that stops notifies once; a restart with a new pid does not count as stopping', async () => {
  const { watcher, queue, notifications } = phase3Watcher({ prefs: pinPrefs([{ kind: 'port', port: 3000 }]) })
  await watcher.applySettings({ notifyNewServices: false })
  queue.push([entry(3000)], [entry(3000, { pid: 99 })], [], [])
  await watcher.poll()
  await watcher.poll()
  assert.equal(notifications.length, 0)
  await watcher.poll()
  assert.deepEqual(notifications.map(item => [item.title, item.body]), [['釘選的服務停止了', ':3000']])
  await watcher.poll()
  assert.equal(notifications.length, 1)
})

test('stopping is not reported for pins that were never running, were removed, or are ignored', async () => {
  const pins = [{ kind: 'port', port: 3000 }, { kind: 'port', port: 4000 }, { kind: 'process', name: 'node5000' }]
  const { watcher, queue, notifications, setPrefs } = phase3Watcher({ prefs: pinPrefs(pins, [{ kind: 'port', port: 4000 }]) })
  queue.push([entry(3000), entry(4000), entry(5000)], [])
  await watcher.poll()
  setPrefs(pinPrefs(pins.slice(1), [{ kind: 'port', port: 4000 }]))
  await watcher.poll()
  assert.deepEqual(notifications.map(item => item.body), ['node5000（所有連接埠）'])
})

test('notification switches stop alerts without losing the baseline, so turning them back on does not backfill', async () => {
  const { watcher, queue, notifications } = phase3Watcher()
  await watcher.applySettings({ notifyNewServices: false })
  queue.push([], [entry(3000)], [entry(3000), entry(4000)])
  await watcher.poll()
  await watcher.poll()
  assert.equal(notifications.length, 0)
  await watcher.applySettings({ notifyNewServices: true })
  await watcher.poll()
  assert.deepEqual(notifications.map(item => item.body), ['node4000 :4000'])
})

test('snooze silences both alerts for exactly one hour, keeps the baseline, and resume ends it early', async () => {
  const { watcher, queue, notifications, posted, advance } = phase3Watcher({ prefs: pinPrefs([{ kind: 'port', port: 3000 }]) })
  queue.push([entry(3000)], [entry(4000)], [entry(4000)], [entry(4000), entry(5000)], [entry(4000), entry(5000), entry(6000)])
  await watcher.poll()
  assert.equal(await watcher.command(COMMANDS.snooze), true)
  assert.deepEqual(posted.at(-1), { type: 'status', snoozedUntil: 1_000_000 + SNOOZE_MS })
  await watcher.poll()
  advance(SNOOZE_MS - 1)
  await watcher.poll()
  assert.equal(notifications.length, 0)
  advance(1)
  assert.equal(watcher.snoozedUntil(), null)
  await watcher.poll()
  assert.deepEqual(notifications.map(item => item.body), ['node5000 :5000'])
  await watcher.command(COMMANDS.snooze)
  await watcher.command(COMMANDS.resume)
  assert.deepEqual(posted.at(-1), { type: 'status', snoozedUntil: null })
  await watcher.poll()
  assert.deepEqual(notifications.map(item => item.body), ['node5000 :5000', 'node6000 :6000'])
  assert.equal(await watcher.command('rm-rf'), false)
})

test('the badge changes only when its content changes, retries after a failure and follows settings and language', async () => {
  const { watcher, queue, badges, failBadge } = phase3Watcher({ prefs: pinPrefs([{ kind: 'port', port: 9999 }]) })
  queue.push([entry(3000)], [entry(3000)], [entry(3000)], [entry(3000)], [entry(9999)])
  await watcher.poll()
  await watcher.poll()
  assert.deepEqual(badges, [{ text: '停 1', tone: 'warning' }])
  await watcher.applySettings({ language: 'en-US' })
  assert.deepEqual(badges.at(-1), { text: 'Off 1', tone: 'warning' })
  failBadge(1)
  await watcher.applySettings({ language: 'zh-TW' })
  assert.equal(badges.length, 2)
  await watcher.poll()
  assert.deepEqual(badges.at(-1), { text: '停 1', tone: 'warning' })
  await watcher.applySettings({ badgePinnedStopped: false })
  assert.equal(badges.at(-1), null)
  await watcher.applySettings({ badgePinnedStopped: true })
  await watcher.poll()
  await watcher.poll()
  assert.equal(badges.at(-1), null, 'the pin is running again')
})

test('the LAN badge counts only the user\'s own, unforwarded, non-ignored servers', async () => {
  const { watcher, queue, badges } = phase3Watcher({ prefs: pinPrefs([], [{ kind: 'port', port: 4000 }]) })
  await watcher.applySettings({ badgeLan: true })
  queue.push([
    entry(3000, { bind: 'all' }), entry(4000, { bind: 'all' }), entry(5000, { bind: 'all', ownedByCurrentUser: false, pid: null, processName: null }),
    entry(6000, { bind: 'all', via: 'container' }), entry(7000, { bind: 'all', knownService: 'airplay-receiver' }), entry(8000),
  ])
  await watcher.poll()
  assert.deepEqual(badges, [{ text: '區網 1', tone: 'warning' }])
})

test('activate keeps exactly one schedule however often the interval changes', async () => {
  const { api, schedules, listeners } = activationApi({ pollSeconds: 120 })
  await plugin.activate(api)
  for (const pollSeconds of [30, 30, 600, 45, 9999]) {
    listeners.settings!({ pollSeconds })
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  assert.deepEqual(schedules.map(entry => entry.seconds), [120, 30, 600, 45, 60])
  assert.equal(schedules.filter(entry => !entry.cancelled).length, 1)
})

test('activate falls back to defaults when settings cannot be read and still polls', async () => {
  const { api, schedules, calls } = activationApi(coded('settings_invalid'))
  await plugin.activate(api)
  assert.deepEqual(schedules.map(entry => entry.seconds), [60])
  assert.equal(calls(), 1)
})

test('activate answers the panel hello with the snooze status and routes tray commands', async () => {
  const { api, listeners, posted } = activationApi()
  await plugin.activate(api)
  listeners.message!({ type: 'hello' })
  listeners.message!(['hello'])
  listeners.message!('hello')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(posted, [{ type: 'status', snoozedUntil: null }])
  listeners.command!(COMMANDS.snooze)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(Number((posted.at(-1) as { snoozedUntil: unknown }).snoozedUntil) > Date.now(), true)
})

test('the panel reads the language setting at load and falls back to the system language', () => {
  const panel = fs.readFileSync(path.join(pluginRoot, 'ui/panel.js'), 'utf8')
  assert.match(panel, /resolveLocale\(sanitizeSettings\(await api\.settings\.get\(\)\)\.settings\.language, navigator\.language\)/)
  assert.match(panel, /return pickLocale\(navigator\.language\)/)
  assert.match(panel, /Number\.isSafeInteger\(until\)/)
})

const { packPlugin } = await import('../port-manager/scripts/pack-plugin.mts')
const { verifyPluginSignature } = await import('../electron/plugin-signature.ts')
const { PluginBroker } = await import('../electron/plugin-broker.ts')
const { PluginFeedController } = await import('../electron/plugin-feed.ts')
const { generateKeyPairSync, createHash } = await import('node:crypto')
const { spawnSync } = await import('node:child_process')
const { unzipSync } = await import('fflate')
const os = await import('node:os')

function withTemp(run: (directory: string) => void) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lpm-test-'))
  try { run(directory) } finally { fs.rmSync(directory, { recursive: true, force: true }) }
}
function writeKey(directory: string) {
  const keyPath = path.join(directory, 'key.pem')
  fs.writeFileSync(keyPath, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  return keyPath
}
function sourceCopy(directory: string) {
  const source = path.join(directory, 'plugin')
  fs.cpSync(pluginRoot, source, { recursive: true })
  return source
}

test('pack: the archive is signed, accepted by the install planner and holds exactly the plugin files', () => {
  withTemp(directory => {
    const keyPath = writeKey(directory)
    const result = packPlugin({ sourceDirectory: sourceCopy(directory), keyPath, outDirectory: path.join(directory, 'out') })
    const files = new Map(Object.entries(unzipSync(fs.readFileSync(result.outputPath))))
    assert.deepEqual([...files.keys()].sort(), ['dist/core.js', 'dist/main.js', 'plugin.json', 'signature.json', 'ui/index.html', 'ui/panel.css', 'ui/panel.js'])
    assert.equal(verifyPluginSignature(files).status, 'valid')
    assert.equal(result.version, readManifest().version)
    assert.match(path.basename(result.outputPath), /^local-port-manager-\d+\.\d+\.\d+\.agentpet-plugin$/)
    const key = fs.readFileSync(keyPath, 'utf8')
    for (const bytes of files.values()) assert.equal(Buffer.from(bytes).includes(key.split('\n')[1]!), false, 'private key material in the archive')
  })
})

test('pack: the same content gives the same SHA-256 in any time zone', () => {
  withTemp(directory => {
    const keyPath = writeKey(directory)
    const source = sourceCopy(directory)
    const hashes = ['UTC', 'Asia/Taipei', 'America/Los_Angeles'].map(zone => {
      const out = path.join(directory, zone.replace('/', '-'))
      const run = spawnSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--input-type=module', '-e',
        `import { packPlugin } from ${JSON.stringify(path.resolve('port-manager/scripts/pack-plugin.mts'))}; packPlugin({ sourceDirectory: ${JSON.stringify(source)}, keyPath: ${JSON.stringify(keyPath)}, outDirectory: ${JSON.stringify(out)} })`],
      { env: { ...process.env, TZ: zone }, encoding: 'utf8' })
      assert.equal(run.status, 0, run.stderr)
      const archive = fs.readdirSync(out).find(name => name.endsWith('.agentpet-plugin'))!
      return createHash('sha256').update(fs.readFileSync(path.join(out, archive))).digest('hex')
    })
    assert.equal(new Set(hashes).size, 1, JSON.stringify(hashes))
  })
})

test('pack: refuses a missing key, symlinks, a stale signature, a wrong id, and skips dot files', () => {
  withTemp(directory => {
    const keyPath = writeKey(directory)
    const out = path.join(directory, 'out')
    assert.throws(() => packPlugin({ sourceDirectory: sourceCopy(directory), keyPath: path.join(directory, 'missing.pem'), outDirectory: out }), /Signing key not found/)

    const linked = sourceCopy(path.join(directory, 'a'))
    fs.symlinkSync(path.join(linked, 'plugin.json'), path.join(linked, 'ui', 'link.js'))
    assert.throws(() => packPlugin({ sourceDirectory: linked, keyPath, outDirectory: out }), /symlink/)

    const signed = sourceCopy(path.join(directory, 'b'))
    fs.writeFileSync(path.join(signed, 'signature.json'), '{}')
    assert.throws(() => packPlugin({ sourceDirectory: signed, keyPath, outDirectory: out }), /signature\.json/)

    const renamed = sourceCopy(path.join(directory, 'c'))
    fs.writeFileSync(path.join(renamed, 'plugin.json'), JSON.stringify({ ...readManifest(), id: 'someone-else' }))
    assert.throws(() => packPlugin({ sourceDirectory: renamed, keyPath, outDirectory: out }), /must declare id local-port-manager/)

    const dotted = sourceCopy(path.join(directory, 'd'))
    fs.writeFileSync(path.join(dotted, '.DS_Store'), 'x')
    fs.writeFileSync(path.join(dotted, 'ui', '.hidden.js'), 'x')
    const result = packPlugin({ sourceDirectory: dotted, keyPath, outDirectory: out })
    assert.equal(result.files.some(name => name.split('/').some(part => part.startsWith('.'))), false)
  })
})

test('prefs saved through the host broker survive a restart and stay in the localPorts directory', () => {
  withTemp(userData => {
    const parsed = parsePluginManifest(readManifest())
    assert.ok(parsed.ok)
    const manifest = parsed.manifest
    fs.mkdirSync(path.join(userData, 'plugins', manifest.id), { recursive: true })
    const NAME = manifest.name
    const createBroker = () => new PluginBroker({
      userDataDirectory: userData,
      getContext: () => ({ manifest, enabled: true, pluginsEnabled: true, dndEnabled: false, storageBytesPerPlugin: 1024 * 1024 }),
      feed: new PluginFeedController({
        emit: () => {}, isPetVisible: () => true, getGlobalState: () => ({ pluginsEnabled: true, dndEnabled: false, rateLimitPer10Min: 60 }),
        getPluginState: () => ({ enabled: true, muted: false, rateLimitPer10Min: 5, name: NAME }), isLinkHostAllowed: () => false,
      }),
      onReaction: () => ({ ok: true }),
    })
    const prefs = serializePrefs(prefsWith({ pins: [{ kind: 'port', port: 3000 }], ignores: [{ kind: 'process', name: 'rapportd' }] })).value
    const first = createBroker()
    assert.deepEqual(first.handle(manifest.id, { id: '1', method: 'storage.set', args: ['prefs', prefs] }), { id: '1', ok: true, value: { stored: true } })
    first.destroy()
    assert.equal(fs.existsSync(path.join(userData, 'plugins', manifest.id, 'data-local-ports', 'storage.json')), true)
    assert.equal(fs.existsSync(path.join(userData, 'plugins', manifest.id, 'data', 'storage.json')), false)

    const second = createBroker()
    const read = second.handle(manifest.id, { id: '2', method: 'storage.get', args: ['prefs'] }) as { ok: true; value: { found: boolean; value: unknown } }
    assert.equal(read.value.found, true)
    assert.deepEqual(sanitizePrefs(read.value.value), { prefs: sanitizePrefs(prefs).prefs, dropped: 0, readOnly: false })
    second.destroy()
  })
})

test('both READMEs mention every setting, command and permission, and list the known limits', () => {
  const readme = fs.readFileSync(path.resolve('port-manager/README.md'), 'utf8')
  const [zh, en] = readme.split(/^## English$/m)
  assert.ok(zh && en, 'README needs a Traditional Chinese part followed by "## English"')
  const manifest = readManifest()
  for (const key of Object.keys(manifest.contributes.settings.properties)) {
    assert.ok(zh.includes(`\`${key}\``), `zh ${key}`)
    assert.ok(en.includes(`\`${key}\``), `en ${key}`)
  }
  for (const command of manifest.contributes.commands) {
    assert.ok(zh.includes(command.title['zh-TW']), `zh ${command.id}`)
    assert.ok(en.includes(command.title['en-US']), `en ${command.id}`)
  }
  for (const permission of ['localPorts', 'schedule', 'storage']) {
    assert.ok(zh.includes(`\`${permission}\``) && en.includes(`\`${permission}\``), permission)
  }
  for (const [part, words] of [[zh, ['rapportd', 'macOS', '暫停', '系統語系']], [en, ['rapportd', 'macOS', 'pause', 'system language']]] as const) {
    for (const word of words) assert.ok(part.includes(word), word)
  }
})
