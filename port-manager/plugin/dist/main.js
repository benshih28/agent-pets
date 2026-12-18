import {
  COMMANDS,
  PREFS_KEY,
  appearedEntries,
  badgeFor,
  createSnooze,
  defaultPrefs,
  defaultSettings,
  errorCodeOf,
  isIgnored,
  lanCount,
  notificationFor,
  resolveLocale,
  ruleKey,
  runningPinKeys,
  sanitizePrefs,
  sanitizeSettings,
  stoppedNotificationFor,
  stoppedPins,
  watchKeys,
} from './core.js'

const QUIET_CODES = new Set(['rate_limited', 'port_inventory_unavailable', 'disabled'])
const QUIET_NOTIFY_CODES = new Set([...QUIET_CODES, 'queue_full'])

export function createPortWatcher({ ports, feed, log, storage, badge, ui, now = () => Date.now(), systemLanguage }) {
  let previous = null
  let previousPins = null
  let prefs = defaultPrefs()
  let ignoreKeys = new Set()
  let settings = defaultSettings()
  let locale = resolveLocale(settings.language, systemLanguage)
  let counts = null
  let badgeShown
  const snooze = createSnooze(now)
  const warn = message => Promise.resolve().then(() => log.warn(message)).catch(() => {})

  async function refreshPrefs() {
    if (!storage) return
    try {
      const stored = await storage.get(PREFS_KEY)
      prefs = sanitizePrefs(stored?.found ? stored.value : undefined).prefs
      ignoreKeys = new Set(prefs.ignores.map(ruleKey))
    } catch (error) {
      const code = errorCodeOf(error)
      if (!QUIET_CODES.has(code)) await warn(`storage.get failed: ${code}`)
    }
  }

  // 只有內容改變才送出；失敗時清掉紀錄，下一次輪詢會再送。
  async function updateBadge() {
    if (!badge || counts === null) return
    const next = badgeFor(counts, settings, locale)
    const key = next === null ? 'none' : `${next.tone}:${next.text}`
    if (key === badgeShown) return
    badgeShown = key
    try {
      await badge.set(next)
    } catch (error) {
      badgeShown = undefined
      const code = errorCodeOf(error)
      if (!QUIET_CODES.has(code)) await warn(`badge.set failed: ${code}`)
    }
  }

  async function notify(item) {
    try {
      await feed.notify(item)
    } catch (error) {
      const code = errorCodeOf(error)
      if (!QUIET_NOTIFY_CODES.has(code)) await warn(`feed.notify failed: ${code}`)
    }
  }

  async function postStatus() {
    if (!ui) return
    try {
      await ui.postMessage({ type: 'status', snoozedUntil: snooze.until() })
    } catch {
      // 面板沒開或訊息被限流都不影響 Worker。
    }
  }

  async function poll() {
    let snapshot
    try {
      snapshot = await ports.list()
    } catch (error) {
      const code = errorCodeOf(error)
      if (!QUIET_CODES.has(code)) await warn(`ports.list failed: ${code}`)
      return
    }
    await refreshPrefs()
    const running = runningPinKeys(snapshot.entries, prefs.pins)
    counts = { stopped: stoppedPins(prefs.pins, running, ignoreKeys).length, lan: lanCount(snapshot.entries, ignoreKeys) }
    await updateBadge()

    // 基準一律記錄，暫停或關掉通知時也一樣，恢復後才不會補發。
    const known = previous
    const knownPins = previousPins
    previous = watchKeys(snapshot.entries)
    previousPins = running
    if (known === null || snooze.until() !== null) return

    if (settings.notifyNewServices) {
      const fresh = appearedEntries(snapshot.entries, known).filter(entry => !isIgnored(entry, ignoreKeys))
      if (fresh.length > 0) await notify(notificationFor(fresh, snapshot.capturedAt, locale))
    }
    if (settings.notifyPinnedStopped) {
      const stopped = stoppedPins(prefs.pins.filter(rule => knownPins.has(ruleKey(rule))), running, ignoreKeys)
      if (stopped.length > 0) await notify(stoppedNotificationFor(stopped, snapshot.capturedAt, locale))
    }
  }

  async function applySettings(raw) {
    settings = sanitizeSettings(raw).settings
    locale = resolveLocale(settings.language, systemLanguage)
    await updateBadge()
    return settings
  }

  async function command(id) {
    if (id === COMMANDS.snooze) snooze.snooze()
    else if (id === COMMANDS.resume) snooze.resume()
    else return false
    await postStatus()
    return true
  }

  return { poll, applySettings, command, postStatus, settings: () => settings, locale: () => locale, snoozedUntil: () => snooze.until() }
}

export default {
  async activate(api) {
    const watcher = createPortWatcher({
      ports: api.ports, feed: api.feed, log: api.log, storage: api.storage, badge: api.badge, ui: api.ui,
      // Worker 讀不到 App 的語言設定；`language` 設定為 auto 時用系統語系。
      systemLanguage: globalThis.navigator?.language,
    })
    let cancel = null
    let interval = null
    const reschedule = seconds => {
      if (seconds === interval) return
      cancel?.()
      interval = seconds
      cancel = api.schedule.every(seconds, watcher.poll)
    }
    const apply = async raw => reschedule((await watcher.applySettings(raw)).pollSeconds)

    try {
      await apply(await api.settings.get())
    } catch (error) {
      await Promise.resolve().then(() => api.log.warn(`settings.get failed: ${errorCodeOf(error)}`)).catch(() => {})
      await apply(undefined)
    }
    api.settings.onChange(value => { void apply(value) })
    api.commands.onInvoke(id => { void watcher.command(id) })
    api.ui.onMessage(message => {
      if (message && typeof message === 'object' && !Array.isArray(message) && message.type === 'hello') void watcher.postStatus()
    })
    await watcher.poll()
  },
}
