import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

import { LocalUsageReader } from '../../electron/local-usage.ts'
import { HistoryStore } from '../../electron/history.ts'
import { PluginBadgeController } from '../../electron/plugin-badges.ts'
import { PluginCommandController } from '../../electron/plugin-commands.ts'
import { PluginEventSourceController } from '../../electron/plugin-event-source.ts'
import { PluginFeedController } from '../../electron/plugin-feed.ts'
import { PluginNetworkClient } from '../../electron/plugin-net.ts'
import { selectBubble } from '../../src/utils/feed-arbiter.ts'
import { createOrderedBatchCoalescer } from '../../electron/ipc/broadcast-coalescer.ts'
import { evictionCandidate } from '../../src/utils/session-eviction.ts'
import { connectTarget, evaluateIn } from '../lib/cdp.mjs'
import { createIsolatedApp, guard, sleep } from '../lib/isolated-app.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const REPEATS = 30
const WORKLOAD = 10_000
const PLUGIN_ID = 'benchmark-plugin'
const NAME = { 'zh-TW': '基準插件', 'en-US': 'Benchmark plugin' }
const HISTORY_NOW = Date.UTC(2026, 9, 26, 12)

function seededRandom(seed) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 0x1_0000_0000
  }
}

function percentile(sorted, fraction) {
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0
}

// 中位數取中間兩筆的平均，p95 用 nearest-rank。
function summarize(values) {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
  return { repeats: values.length, medianMs: Number(median.toFixed(3)), p95Ms: Number(percentile(sorted, 0.95).toFixed(3)) }
}

async function measure(name, operation, repeats = REPEATS) {
  for (let index = 0; index < 3; index += 1) await operation()
  const values = []
  for (let index = 0; index < repeats; index += 1) {
    const start = performance.now()
    await operation()
    values.push(performance.now() - start)
  }
  return { name, ...summarize(values) }
}

function emptyHistoryStub() {
  return {
    localUsageSince: () => 0,
    batch: callback => callback(),
    recordTokenUsage: () => false,
  }
}

function makeLocalUsageCorpus(directory) {
  const home = join(directory, 'home')
  const sessions = join(home, '.claude', 'projects')
  mkdirSync(sessions, { recursive: true })
  const random = seededRandom(18_001)
  const lines = []
  let totalBytes = 0
  while (totalBytes < 4 * 1024 * 1024) {
    const payload = Math.floor(random() * 0x1_0000_0000).toString(16).padStart(8, '0')
    const line = `${JSON.stringify({ type: 'user', message: payload.repeat(110), seq: lines.length })}\n`
    lines.push(line)
    totalBytes += Buffer.byteLength(line)
  }
  const base = Buffer.from(lines.join(''), 'utf8').subarray(0, 4 * 1024 * 1024)
  for (let index = 0; index < 50; index += 1) {
    writeFileSync(join(sessions, `${String(index).padStart(2, '0')}.jsonl`), base)
  }
  const appendLine = Buffer.from(`${JSON.stringify({ type: 'user', message: 'q'.repeat(900) })}\n`, 'utf8')
  const appendChunk = Buffer.concat(Array.from({ length: Math.ceil((1024 * 1024) / appendLine.length) }, () => appendLine))
    .subarray(0, 1024 * 1024)
  return { home, firstFile: join(sessions, '00.jsonl'), base: Buffer.from(base), appendChunk }
}

function newLocalUsageReader(home) {
  return new LocalUsageReader({ homeDir: home, history: emptyHistoryStub(), now: () => HISTORY_NOW })
}

function makeAgentEvents() {
  const random = seededRandom(18_002)
  const states = ['thinking', 'tool-running', 'success', 'idle', 'error']
  return Array.from({ length: WORKLOAD }, (_, index) => {
    const sessionIndex = Math.floor(random() * 1_000)
    return {
      source: sessionIndex % 2 === 0 ? 'codex' : 'claude',
      sessionId: `session-${sessionIndex.toString().padStart(4, '0')}`,
      state: states[Math.floor(random() * states.length)],
      timestamp: HISTORY_NOW + index,
    }
  })
}

function runIndexedAgentState(events) {
  const sessions = new Map()
  for (const event of events) {
    const key = `${event.source}:${event.sessionId}`
    const current = sessions.get(key)
    if (current) {
      current.state = event.state
      current.lastSeenAt = event.timestamp
      continue
    }
    if (sessions.size >= 1_000) sessions.delete(evictionCandidate(sessions.values()).key)
    sessions.set(key, {
      key,
      source: event.source,
      sessionId: event.sessionId,
      state: event.state,
      lastSeenAt: event.timestamp,
    })
  }
  return [...sessions.values()].filter(session => session.state !== 'offline').length
}

function makeFeedController(nowRef, idRef) {
  return new PluginFeedController({
    emit: () => {},
    isPetVisible: () => true,
    getGlobalState: () => ({ pluginsEnabled: true, dndEnabled: false }),
    getPluginState: () => ({ enabled: true, muted: false, name: NAME }),
    isLinkHostAllowed: () => true,
    now: () => nowRef.value,
    createId: () => `feed-${String(idRef.value++).padStart(8, '0')}`,
  })
}

function benchmarkFeedQueue() {
  const now = { value: HISTORY_NOW }
  const id = { value: 0 }
  const controller = makeFeedController(now, id)
  for (let index = 0; index < WORKLOAD; index += 1) {
    now.value += 600_001
    const result = controller.submit(PLUGIN_ID, {
      title: 'Queue item',
      body: `Notification ${index}`,
      priority: index % 5 === 0 ? 'low' : 'normal',
    })
    if (result.accepted) controller.complete(result.itemId)
  }
  return controller.getQueueDepth()
}

function benchmarkBadges() {
  let now = HISTORY_NOW
  const controller = new PluginBadgeController({
    getContext: () => ({ enabled: true, pluginsEnabled: true, contributesBadge: true, pluginName: NAME, targetPetId: null }),
    now: () => now,
  })
  for (let index = 0; index < WORKLOAD; index += 1) {
    now += 1_000
    controller.set(PLUGIN_ID, { text: String(index), tone: 'info' })
  }
  return controller.list().length
}

function benchmarkCommands() {
  let now = HISTORY_NOW
  let dispatched = 0
  const controller = new PluginCommandController({
    getContext: () => ({ enabled: true, pluginsEnabled: true, commandIds: ['open'] }),
    dispatch: () => { dispatched += 1; return true },
    now: () => now,
  })
  for (let index = 0; index < WORKLOAD; index += 1) {
    now += 1_000
    controller.invoke(PLUGIN_ID, 'open')
  }
  return dispatched
}

function benchmarkBroadcastCoalesced() {
  const scheduled = []
  let coalescedSends = 0
  let deliveredEvents = 0
  const enqueue = createOrderedBatchCoalescer(events => {
    coalescedSends += 1
    deliveredEvents += events.length
  }, callback => scheduled.push(callback))
  for (let index = 0; index < WORKLOAD; index += 1) enqueue(index)
  while (scheduled.length > 0) scheduled.shift()()
  if (deliveredEvents !== WORKLOAD) throw new Error('Broadcast batch dropped events')
  return { coalescedSends, deliveredEvents }
}

function benchmarkEventSource() {
  let now = HISTORY_NOW
  const controller = new PluginEventSourceController({
    getContext: () => ({ enabled: true, pluginsEnabled: true, pluginName: NAME, family: 'benchmark', displayName: NAME }),
    onChanged: () => {},
    now: () => now,
    wallNow: () => now,
    schedule: () => 0,
    cancel: () => {},
  })
  for (let index = 0; index < WORKLOAD; index += 1) {
    controller.emit(PLUGIN_ID, { sessionId: `session-${index}`, state: 'thinking' })
  }
  const result = controller.list().length
  controller.destroy()
  return result
}

function benchmarkFeedLimiter() {
  const controller = makeFeedController({ value: HISTORY_NOW }, { value: 0 })
  let allowed = 0
  for (let index = 0; index < WORKLOAD; index += 1) {
    if (controller.consumeRateLimit(PLUGIN_ID).allowed) allowed += 1
  }
  return allowed
}

async function benchmarkNetLimiter() {
  const client = new PluginNetworkClient({
    lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async () => new Response('ok', { headers: { 'content-type': 'text/plain' } }),
    now: () => HISTORY_NOW,
  })
  let limited = 0
  for (let index = 0; index < WORKLOAD; index += 1) {
    const result = await client.fetch(PLUGIN_ID, 'https://example.com/', undefined, ['example.com'], {
      maxResponseBytes: 1_024,
      timeoutMs: 1_000,
      requestsPerMinute: 30,
    })
    if (!result.ok && result.error === 'rate_limited') limited += 1
  }
  return limited
}

function historyDates() {
  return Array.from({ length: 7 }, (_, index) => `2026-10-${String(20 + index).padStart(2, '0')}`)
}

function seedHistoryStore(directory) {
  const store = new HistoryStore(join(directory, 'history.sqlite'), {
    now: () => HISTORY_NOW,
    localDate: timestamp => new Date(timestamp).toISOString().slice(0, 10),
  })
  const database = store.database
  const insertEvent = database.prepare(`
    INSERT INTO events(event_id, source_event_id, schema_version, type, trust, adapter_id, agent_id,
      session_id, project_id, pet_id, local_date, occurred_at, received_at, state, active_delta_ms,
      completion_kind, token_input, token_output, token_quality, payload_json)
    VALUES (?, NULL, 2, 'agent.status', 'adapter_verified', 'codex', 'codex', ?, ?, 'aang-airbender',
      ?, ?, ?, 'success', 1000, 'success', 10, 5, 'exact', '{}')
  `)
  const insertStat = database.prepare(`
    INSERT INTO daily_stats(local_date, sessions_completed, sessions_failed, active_ms, token_input,
      token_output, token_quality, pet_id, project_id, adapter_id)
    VALUES (?, 1, 0, 1000, 10, 5, 'exact', 'aang-airbender', ?, 'codex')
  `)
  database.exec('BEGIN')
  const dates = historyDates()
  let firstProject = ''
  try {
    for (let index = 0; index < 100_000; index += 1) {
      const projectId = index.toString(16).padStart(32, '0')
      if (index === 0) firstProject = projectId
      const localDate = dates[index % dates.length]
      const occurredAt = HISTORY_NOW - (index % (7 * 24)) * 60 * 60 * 1_000
      insertEvent.run(`event-${String(index).padStart(6, '0')}`, `session-${index}`, projectId, localDate, occurredAt, occurredAt)
      insertStat.run(localDate, projectId)
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    store.close()
    throw error
  }
  return { store, firstProject }
}

function getHistoryPlan(store, projectId) {
  const dates = historyDates()
  const placeholders = dates.map(() => '?').join(', ')
  const plan = sql => store.database.prepare(`EXPLAIN QUERY PLAN ${sql}`)
  const allProjects = plan(`
    SELECT local_date, sessions_completed, sessions_failed, active_ms, token_input, token_output, token_quality
    FROM daily_stats WHERE (pet_id = ? OR pet_id = ?) AND local_date IN (${placeholders})
  `).all('aang-airbender', 'local-usage', ...dates).map(row => String(row.detail ?? ''))
  const selectedProject = plan(`
    SELECT local_date, sessions_completed, sessions_failed, active_ms, token_input, token_output, token_quality
    FROM daily_stats WHERE (pet_id = ? OR pet_id = ?) AND project_id = ? AND local_date IN (${placeholders})
  `).all('aang-airbender', 'local-usage', projectId, ...dates).map(row => String(row.detail ?? ''))
  return { sevenDay: allProjects, selectedProject }
}

async function readCounters(port) {
  const value = await evaluateIn(port, item => item.type === 'node', 'JSON.stringify({calls:globalThis.__agentPetsE2E.calls,blockedExecs:globalThis.__agentPetsE2E.blockedExecs.length})')
  return typeof value === 'string' ? JSON.parse(value) : null
}

async function measurePanelSettingsFirstOpen(debugPort) {
  const page = await connectTarget(debugPort, target => target.type === 'page' && target.url.endsWith('#panel'))
  await page.send('Page.enable')
  await page.send('Runtime.enable')
  await page.send('Network.enable')
  await page.send('Network.setCacheDisabled', { cacheDisabled: true })
  const samples = []
  try {
    for (let index = 0; index < REPEATS; index += 1) {
      await page.send('Page.reload', { ignoreCache: true })
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        try {
          const ready = await page.evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('button[aria-label="設定"]'))`)
          if (ready) break
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      const elapsed = await page.evaluate(`(() => {
        const start = performance.now()
        const button = document.querySelector('button[aria-label="設定"]')
        if (!button) throw new Error('Settings trigger did not load')
        button.click()
        return new Promise((resolve, reject) => {
          const deadline = performance.now() + 8_000
          const check = () => {
            if (document.querySelector('.settings-layout .settings-toolbar')) {
              observer.disconnect()
              resolve(performance.now() - start)
            } else if (performance.now() > deadline) {
              observer.disconnect()
              reject(new Error('Settings first render timed out'))
            } else requestAnimationFrame(check)
          }
          const observer = new MutationObserver(check)
          observer.observe(document.body, { childList: true, subtree: true })
          check()
        })
      })()`, 15_000)
      samples.push(Number(elapsed.toFixed(3)))
    }
  } finally {
    await page.send('Network.setCacheDisabled', { cacheDisabled: false })
    page.close()
  }
  return { name: 'settingsFirstOpen', ...summarize(samples), samplesMs: samples }
}

let coldStartApp = null
guard(() => coldStartApp?.close())

async function coldStartSample(index) {
  const inspectPort = 29_100 + index
  const debugPort = 29_200 + index
  coldStartApp = createIsolatedApp({ cwd: ROOT })
  const start = performance.now()
  const run = coldStartApp.start(['--inspect-port', String(inspectPort), '--debug-port', String(debugPort)])
  try {
    await run.ready({ timeoutMs: 30_000, intervalMs: 10 })
    const startCounters = await readCounters(inspectPort)
    const deadline = Date.now() + 30_000
    let pageLoaded = false
    while (Date.now() < deadline) {
      try {
        const state = await evaluateIn(debugPort, target => target.type === 'page' && target.url === 'agent-pets://app/index.html', 'document.readyState')
        if (state === 'complete') { pageLoaded = true; break }
      } catch {}
      await sleep(100)
    }
    if (!pageLoaded) throw new Error('First isolated Electron window did not finish loading')
    const coldStartMs = Number((performance.now() - start).toFixed(3))
    const settingsFirstOpen = await measurePanelSettingsFirstOpen(debugPort)
    const endCounters = await readCounters(inspectPort)
    return { ms: coldStartMs, settingsFirstOpen, callsStart: startCounters?.calls, callsEnd: endCounters?.calls, blockedStart: startCounters?.blockedExecs, blockedEnd: endCounters?.blockedExecs }
  } finally {
    run.child.kill('SIGINT')
    await Promise.race([run.exited, sleep(8_000)])
    coldStartApp.close()
  }
}

async function main() {
  const temporaryRoot = mkdtempSync(join(tmpdir(), 'agent-pets-phase18-bench-'))
  const results = {}
  try {
    const corpus = makeLocalUsageCorpus(temporaryRoot)
    results.localUsageFirstScan = await measure('localUsageFirstScan', async () => {
      await newLocalUsageReader(corpus.home).scan()
    })
    const incrementalSamples = []
    for (let index = 0; index < REPEATS; index += 1) {
      writeFileSync(corpus.firstFile, corpus.base)
      const reader = newLocalUsageReader(corpus.home)
      await reader.scan()
      appendFileSync(corpus.firstFile, corpus.appendChunk)
      const start = performance.now()
      await reader.scan()
      incrementalSamples.push(performance.now() - start)
    }
    results.localUsageAppend1MB = { name: 'localUsageAppend1MB', ...summarize(incrementalSamples) }

    const events = makeAgentEvents()
    results.agentState10kIndexed = await measure('agentState10kIndexed', () => runIndexedAgentState(events))
    const candidates = Array.from({ length: WORKLOAD }, (_, index) => ({
      presentationSay: index % 17 === 0,
      agentToast: index % 19 === 0,
      activity: index % 3 === 0,
      pluginFeed: { priority: index % 2 === 0 ? 'normal' : 'low', controls: { pluginsEnabled: true, enabled: true, muted: false, dnd: false, visible: true } },
    }))
    results.bubbleArbiter10k = await measure('bubbleArbiter10k', () => {
      let selected = 0
      for (const candidate of candidates) if (selectBubble(candidate)) selected += 1
      return selected
    })
    results.pluginFeedQueue10k = await measure('pluginFeedQueue10k', benchmarkFeedQueue)

    results.netLimiter10k = await measure('netLimiter10k', benchmarkNetLimiter)
    results.feedLimiter10k = await measure('feedLimiter10k', benchmarkFeedLimiter)
    results.badgeLimiter10k = await measure('badgeLimiter10k', benchmarkBadges)
    results.eventSourceLimiter10k = await measure('eventSourceLimiter10k', benchmarkEventSource)
    results.commandLimiter10k = await measure('commandLimiter10k', benchmarkCommands)
    results.broadcastCoalesced10k = await measure('broadcastCoalesced10k', benchmarkBroadcastCoalesced)
    results.broadcastMessageCounts = benchmarkBroadcastCoalesced()

    const userFilePath = join(temporaryRoot, 'bounded-user-file.jsonl')
    writeFileSync(userFilePath, Buffer.alloc(1024 * 1024, 0x61))
    results.userFileReadSync1MB = await measure('userFileReadSync1MB', () => readFileSync(userFilePath).byteLength)
    results.userFileReadAsync1MB = await measure('userFileReadAsync1MB', async () => (await readFile(userFilePath)).byteLength)

    const { store, firstProject } = seedHistoryStore(temporaryRoot)
    results.historySevenDay100k = await measure('historySevenDay100k', () => store.getSummary())
    results.historyProject100k = await measure('historyProject100k', () => store.getSummary('aang-airbender', firstProject))
    results.historyExplain = getHistoryPlan(store, firstProject)
    store.close()

    results.coldStart = []
    try {
      for (let index = 0; index < 5; index += 1) results.coldStart.push(await coldStartSample(index))
    } catch (error) {
      results.coldStartError = error instanceof Error ? error.message : 'Isolated Electron cold start failed'
    }

    const coldStartSamples = results.coldStart.map(sample => sample.ms)
    results.coldStartSummary = coldStartSamples.length === 0 ? null : summarize(coldStartSamples)
    const settingsFirstOpenSamples = results.coldStart.flatMap(sample => sample.settingsFirstOpen?.samplesMs ?? [])
    results.settingsFirstOpenSummary = settingsFirstOpenSamples.length === 0 ? null : summarize(settingsFirstOpenSamples)

    const measureDirectory = directory => {
      let bytes = 0
      let files = 0
      const visit = current => {
        for (const entry of readdirSync(current, { withFileTypes: true })) {
          const path = join(current, entry.name)
          if (entry.isDirectory()) visit(path)
          else if (entry.isFile()) { bytes += statSync(path).size; files += 1 }
        }
      }
      visit(join(ROOT, directory))
      return { files, bytes }
    }
    results.bundleSizes = { renderer: measureDirectory('dist/'), main: measureDirectory('dist-electron/') }
    results.workload = { seedBase: 18_000, repetitions: REPEATS, localUsageFiles: 50, localUsageBytes: 200 * 1024 * 1024, agentSessions: 1_000, agentEvents: WORKLOAD, historyEvents: 100_000, callsPerLimiter: WORKLOAD }
    console.log(JSON.stringify(results, null, 2))
    if (results.coldStartError) process.exitCode = 1
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true })
  }
}

await main()
