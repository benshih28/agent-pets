export const LOCALES = Object.freeze(['zh-TW', 'en-US'])
export const DEFAULT_LOCALE = 'zh-TW'

// 宿主上限：ports.list 每插件每 60 秒 12 次，Worker 與面板共用。
export const LIST_CALLS_PER_MINUTE = 12
export const WORKER_POLL_SECONDS = 30
export const PANEL_REFRESH_MS = 10_000
// 面板分到的額度是總額度扣掉 Worker 輪詢用掉的；額度或輪詢間隔改了，面板間隔跟著變。
export const PANEL_MIN_GAP_MS = Math.floor(60_000 / (LIST_CALLS_PER_MINUTE - callsPerMinute(WORKER_POLL_SECONDS * 1000))) + 1
export const ENTRY_ID_TTL_MS = 30_000
export const BACKOFF_MS = Object.freeze([15_000, 30_000, 60_000])

export const FEED_TITLE_MAX = 60
export const FEED_BODY_MAX = 240
export const FEED_DEDUPE_MAX = 128
export const MAX_LISTED = 4
export const MAX_NAME = 32

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

/** 滑動視窗含兩端：間隔 g 毫秒的呼叫在 60 秒內最多 ⌊60000 ÷ g⌋ + 1 次。 */
export function callsPerMinute(gapMs) {
  return Math.floor(60_000 / gapMs) + 1
}

export function pickLocale(language) {
  if (typeof language !== 'string' || language.length === 0) return DEFAULT_LOCALE
  return language.toLowerCase().startsWith('zh') ? 'zh-TW' : 'en-US'
}

export const TEXT = deepFreeze({
  'zh-TW': {
    title: '本機連接埠',
    refresh: '重新整理',
    refreshing: '更新中…',
    updatedAgo: '最後更新',
    neverUpdated: '尚未更新',
    empty: '目前沒有正在監聽的連接埠。',
    open: '在瀏覽器開啟',
    openShort: '開啟',
    end: '結束',
    experimental: '實驗性支援（Linux）：結果可能不完整。',
    lan: '區網可連線：同一個網路的人都連得到這個服務。建議改綁 127.0.0.1。',
    unknownProcess: '其他使用者或系統的程序',
    started: '啟動於',
    via: { wsl: '經由 WSL 轉發', container: '經由容器轉發' },
    bind: { loopback: '僅本機', all: '所有網路介面', other: '特定位址' },
    truncated: '連接埠太多，只顯示前 512 個。',
    opened: '已在瀏覽器開啟。',
    retryIn: seconds => `${seconds} 秒後自動重試。`,
    paused: '自動更新已停止。',
    listSeparator: '、',
    notify: {
      title: count => (count === 1 ? '有新的本機服務' : `有 ${count} 個新的本機服務`),
      stoppedTitle: count => (count === 1 ? '釘選的服務停止了' : `${count} 個釘選的服務停止了`),
    },
    badge: { stopped: count => `停 ${count}`, lan: count => `區網 ${count}` },
    snoozedUntil: time => `通知已暫停到 ${time}。`,
    results: {
      terminated: '已結束。',
      still_listening: '程式已結束，但連接埠仍被占用（可能有其他程序在監聽）。',
      cancelled: '已取消，沒有結束任何程式。',
      gone: '這個程式已經不在了。',
    },
    services: {
      'airplay-receiver': 'AirPlay 接收器。可在「系統設定 → 一般 → AirDrop 與接力」關閉，請不要結束這個系統程序。',
    },
    organize: {
      search: '搜尋',
      searchPlaceholder: '連接埠、程式名稱或 pid',
      filters: '篩選',
      mine: '只看我的',
      lan: '只看區網可連線',
      openable: '只看可開啟的',
      hideForwarded: '隱藏系統與轉發',
      groupBy: '分組',
      groups: { none: '不分組', process: '依程式', status: '依狀態' },
      pinnedGroup: '釘選',
      lanGroup: '區網可連線',
      otherGroup: '其他',
      systemGroup: '系統與其他使用者',
      more: '詳細與釘選',
      moreFor: port => `:${port} 的詳細與釘選`,
      lanShort: '區網可連線',
      pinAs: '釘選',
      ignoreAs: '忽略',
      ruleShort: { port: '連接埠', process: '程式', processPort: '程式＋連接埠' },
      activeFilters: count => `篩選（${count}）`,
      groupCount: count => `${count} 個`,
      showAll: count => `顯示其餘 ${count} 個`,
      showLess: '收起',
      pin: { port: '釘選這個連接埠', process: '釘選這個程式', processPort: '釘選這個程式的這個連接埠' },
      ignore: { port: '忽略這個連接埠', process: '忽略這個程式', processPort: '忽略這個程式的這個連接埠' },
      unpin: '取消釘選',
      unignore: '取消忽略',
      notRunning: '未在執行',
      allPorts: '所有連接埠',
      ignoredRules: count => `忽略規則（${count}）`,
      noIgnoredRules: '沒有忽略規則。',
      shown: (shown, total) => `顯示 ${shown}／${total} 個`,
      hiddenByIgnore: count => `${count} 個因忽略規則而隱藏`,
      noMatch: '沒有符合搜尋或篩選條件的連接埠。',
      pinLimit: max => `最多只能釘選 ${max} 條規則，請先取消一些。`,
      ignoreLimit: max => `最多只能有 ${max} 條忽略規則，請先取消一些。`,
      repaired: '部分存下來的設定格式不對，已略過那些項目。',
      readOnly: '設定是由較新版本的插件存的。這個版本只會讀取，不會修改，所以這次的變更不會存下來。',
    },
    unknownResult: '完成。',
    unknownError: code => `發生未預期的錯誤（${code}）。請重新整理後再試一次。`,
  },
  'en-US': {
    title: 'Local ports',
    refresh: 'Refresh',
    refreshing: 'Refreshing…',
    updatedAgo: 'Updated',
    neverUpdated: 'Not updated yet',
    empty: 'Nothing is listening right now.',
    open: 'Open in browser',
    openShort: 'Open',
    end: 'End',
    experimental: 'Experimental support (Linux): the list may be incomplete.',
    lan: 'Reachable from your network: anyone on the same network can connect. Consider binding to 127.0.0.1.',
    unknownProcess: 'Another user or system process',
    started: 'Started',
    via: { wsl: 'Forwarded by WSL', container: 'Forwarded by a container runtime' },
    bind: { loopback: 'This computer only', all: 'All network interfaces', other: 'A specific address' },
    truncated: 'There are too many ports; only the first 512 are shown.',
    opened: 'Opened in your browser.',
    retryIn: seconds => `Retrying automatically in ${seconds} s.`,
    paused: 'Automatic refresh has stopped.',
    listSeparator: ', ',
    notify: {
      title: count => (count === 1 ? 'New local server' : `${count} new local servers`),
      stoppedTitle: count => (count === 1 ? 'A pinned service stopped' : `${count} pinned services stopped`),
    },
    badge: { stopped: count => `Off ${count}`, lan: count => `LAN ${count}` },
    snoozedUntil: time => `Alerts are paused until ${time}.`,
    results: {
      terminated: 'Ended.',
      still_listening: 'The program ended, but the port is still in use (another process may be listening).',
      cancelled: 'Cancelled. Nothing was ended.',
      gone: 'That program is already gone.',
    },
    services: {
      'airplay-receiver': 'AirPlay Receiver. Turn it off in System Settings → General → AirDrop & Handoff instead of ending this system process.',
    },
    organize: {
      search: 'Search',
      searchPlaceholder: 'Port, program name or pid',
      filters: 'Filters',
      mine: 'Mine only',
      lan: 'Network-reachable only',
      openable: 'Openable only',
      hideForwarded: 'Hide system and forwarded',
      groupBy: 'Group',
      groups: { none: 'No grouping', process: 'By program', status: 'By status' },
      pinnedGroup: 'Pinned',
      lanGroup: 'Reachable from your network',
      otherGroup: 'Other',
      systemGroup: 'System and other users',
      more: 'Details and pinning',
      moreFor: port => `Details and pinning for :${port}`,
      lanShort: 'Network-reachable',
      pinAs: 'Pin',
      ignoreAs: 'Ignore',
      ruleShort: { port: 'Port', process: 'Program', processPort: 'Program + port' },
      activeFilters: count => `Filters (${count})`,
      groupCount: count => `${count}`,
      showAll: count => `Show ${count} more`,
      showLess: 'Show fewer',
      pin: { port: 'Pin this port', process: 'Pin this program', processPort: 'Pin this program on this port' },
      ignore: { port: 'Ignore this port', process: 'Ignore this program', processPort: 'Ignore this program on this port' },
      unpin: 'Unpin',
      unignore: 'Stop ignoring',
      notRunning: 'Not running',
      allPorts: 'all ports',
      ignoredRules: count => `Ignore rules (${count})`,
      noIgnoredRules: 'No ignore rules.',
      shown: (shown, total) => `Showing ${shown} of ${total}`,
      hiddenByIgnore: count => `${count} hidden by ignore rules`,
      noMatch: 'No ports match the search or filters.',
      pinLimit: max => `You can pin at most ${max} rules. Unpin some first.`,
      ignoreLimit: max => `You can have at most ${max} ignore rules. Remove some first.`,
      repaired: 'Some saved settings were not valid and were skipped.',
      readOnly: 'These settings were saved by a newer version of the plugin. This version only reads them, so changes made now are not saved.',
    },
    unknownResult: 'Done.',
    unknownError: code => `Something unexpected happened (${code}). Refresh and try again.`,
  },
})

/**
 * 各操作會 reject 的錯誤碼，與 agent-pets-plugin.d.ts 的 Rejects 一致。
 * retry：面板是否自動重試；stop：面板停止自動更新（權限或插件狀態問題，重試也不會好）。
 */
export const OPERATION_ERRORS = deepFreeze({
  list: ['not_permitted', 'rate_limited', 'port_inventory_unavailable', 'disabled', 'invalid_request'],
  openInBrowser: ['denied', 'not_permitted', 'invalid_request', 'entry_stale', 'not_openable', 'rate_limited', 'port_inventory_unavailable', 'host_unavailable', 'disabled'],
  terminate: ['denied', 'not_permitted', 'invalid_request', 'entry_stale', 'process_protected', 'rate_limited', 'port_inventory_unavailable', 'host_unavailable', 'disabled'],
  storageGet: ['invalid_request', 'too_large', 'disabled', 'not_permitted'],
  storageSet: ['invalid_request', 'too_large', 'disabled', 'not_permitted'],
  settingsGet: ['not_permitted', 'settings_invalid', 'disabled'],
})

export const ERROR_BEHAVIOR = deepFreeze({
  rate_limited: 'retry',
  port_inventory_unavailable: 'retry',
  not_permitted: 'stop',
  disabled: 'stop',
})

// 鍵為 `<操作>.<錯誤碼>` 時優先，否則用 `<錯誤碼>`。
export const ERROR_COPY = deepFreeze({
  'zh-TW': {
    not_permitted: '這個插件沒有列出連接埠的權限。請到「設定 → 插件」確認權限，或重新安裝插件。',
    'openInBrowser.not_permitted': '這個插件沒有「在瀏覽器開啟」的權限。請到「設定 → 插件」確認權限。',
    'terminate.not_permitted': '這個插件沒有「結束程式」的權限。請到「設定 → 插件」確認權限。',
    rate_limited: '更新太頻繁，系統暫時擋下了。稍等一下就會自動恢復。',
    'openInBrowser.rate_limited': '一分鐘內開啟太多次了，請稍等一下再試。',
    'terminate.rate_limited': '已經有一個確認視窗開著，或一分鐘內操作太多次。請先處理確認視窗，或稍等一下再試。',
    port_inventory_unavailable: '暫時讀不到本機的連接埠清單（系統工具沒有回應）。會自動再試一次。',
    disabled: '插件已停用，或 Agent Pets 關閉了所有插件。請到「設定 → 插件」重新啟用。',
    invalid_request: '這個項目的資料格式不對。請重新整理後再試一次。',
    entry_stale: '清單已經過期（項目只保留 30 秒，或程式剛好重新啟動）。已重新整理，請再按一次。',
    not_openable: '這個服務不能從這裡開啟：它可能不屬於你、只綁在特定位址，或是 Agent Pets 自己的服務。',
    process_protected: '這是系統、容器或其他使用者的程式，為了安全不能從這裡結束。',
    'openInBrowser.denied': '需要你親自點按鈕才能開啟。請再按一次。',
    denied: '需要你親自點按鈕才能操作；如果剛剛連續取消了 3 次，10 分鐘內不會再跳出確認視窗。',
    host_unavailable: 'Agent Pets 現在沒辦法顯示視窗（例如主視窗還沒準備好）。請稍後再試。',
    'storageGet.not_permitted': '這個插件沒有儲存權限，讀不到釘選與忽略規則。請到「設定 → 插件」確認權限。',
    'storageSet.not_permitted': '這個插件沒有儲存權限，釘選與忽略的變更沒有存下來。請到「設定 → 插件」確認權限。',
    'storageGet.too_large': '存下來的設定太大，讀不出來。已改用預設值。',
    'storageSet.too_large': '設定太大，存不下來，已還原剛才的變更。可以到「設定 → 插件」調高儲存上限，或移除一些規則。',
    'storageGet.invalid_request': '讀取設定時發生錯誤，已改用預設值。',
    'storageSet.invalid_request': '設定的格式不對，沒有存下來，已還原剛才的變更。',
    'storageGet.disabled': '插件已停用，讀不到釘選與忽略規則。請到「設定 → 插件」重新啟用。',
    'storageSet.disabled': '插件已停用，剛才的變更沒有存下來，已還原。請到「設定 → 插件」重新啟用。',
    'settingsGet.not_permitted': '這個插件讀不到自己的設定，改用預設值。請到「設定 → 插件」確認插件狀態。',
    'settingsGet.settings_invalid': '設定的內容不正確，改用預設值。請到「設定 → 插件 → 本機連接埠管理 → 設定」重新儲存一次。',
    'settingsGet.disabled': '插件已停用，讀不到設定，改用預設值。請到「設定 → 插件」重新啟用。',
  },
  'en-US': {
    not_permitted: 'This plugin is not allowed to list ports. Check its permissions in Settings → Plugins, or reinstall it.',
    'openInBrowser.not_permitted': 'This plugin is not allowed to open services in the browser. Check its permissions in Settings → Plugins.',
    'terminate.not_permitted': 'This plugin is not allowed to end programs. Check its permissions in Settings → Plugins.',
    rate_limited: 'Refreshing too often; Agent Pets paused it briefly. It will resume on its own.',
    'openInBrowser.rate_limited': 'Too many opens in one minute. Wait a moment and try again.',
    'terminate.rate_limited': 'A confirmation is already open, or there were too many attempts in one minute. Answer the confirmation or wait a moment.',
    port_inventory_unavailable: 'Could not read the list of local ports (the system tool did not answer). It will try again automatically.',
    disabled: 'The plugin is off, or Agent Pets has turned off all plugins. Turn it on again in Settings → Plugins.',
    invalid_request: 'This item is not valid any more. Refresh and try again.',
    entry_stale: 'The list was out of date (items last 30 seconds, or the program restarted). It has been refreshed; press the button again.',
    not_openable: 'This service cannot be opened from here: it may belong to someone else, listen on a specific address, or be part of Agent Pets.',
    process_protected: 'This is a system, container or other user\'s program. For safety it cannot be ended from here.',
    'openInBrowser.denied': 'Opening needs a click from you. Press the button again.',
    denied: 'This needs a click from you. If you cancelled three times in a row, no confirmation appears for 10 minutes.',
    host_unavailable: 'Agent Pets cannot show a window right now (for example, the main window is not ready). Try again later.',
    'storageGet.not_permitted': 'This plugin is not allowed to store data, so pins and ignore rules cannot be read. Check its permissions in Settings → Plugins.',
    'storageSet.not_permitted': 'This plugin is not allowed to store data, so the change was not saved. Check its permissions in Settings → Plugins.',
    'storageGet.too_large': 'The saved settings are too large to read. Defaults are used instead.',
    'storageSet.too_large': 'The settings are too large to save, so the change was undone. Raise the storage limit in Settings → Plugins, or remove some rules.',
    'storageGet.invalid_request': 'Reading the settings failed. Defaults are used instead.',
    'storageSet.invalid_request': 'The settings were not valid and were not saved. The change was undone.',
    'storageGet.disabled': 'The plugin is off, so pins and ignore rules cannot be read. Turn it on again in Settings → Plugins.',
    'storageSet.disabled': 'The plugin is off, so the change was not saved and was undone. Turn it on again in Settings → Plugins.',
    'settingsGet.not_permitted': 'This plugin cannot read its settings, so defaults are used. Check the plugin in Settings → Plugins.',
    'settingsGet.settings_invalid': 'The settings are not valid, so defaults are used. Save them again in Settings → Plugins → Local Port Manager → Settings.',
    'settingsGet.disabled': 'The plugin is off, so its settings cannot be read and defaults are used. Turn it on again in Settings → Plugins.',
  },
})

export function errorCodeOf(error) {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : 'error'
}

export function describeError(operation, code, locale) {
  const copy = ERROR_COPY[locale] ?? ERROR_COPY[DEFAULT_LOCALE]
  return copy[`${operation}.${code}`] ?? copy[code] ?? TEXT[locale in TEXT ? locale : DEFAULT_LOCALE].unknownError(code)
}

export function describeResult(result, locale) {
  const text = TEXT[locale] ?? TEXT[DEFAULT_LOCALE]
  return text.results[result] ?? text.unknownResult
}

export function backoffDelay(attempt) {
  return BACKOFF_MS[Math.min(Math.max(attempt, 0), BACKOFF_MS.length - 1)]
}

export const entryKey = entry => `${entry.pid ?? '-'}:${entry.port}:${entry.bind}`

/** 判斷畫面需不需要重畫；`id` 每次 list 都會換，不算變化。 */
export function entrySignature(entry) {
  return [entry.port, entry.bind, entry.processName, entry.pid, entry.ownedByCurrentUser, entry.via, entry.startedAt, entry.knownService].join('\u0000')
}

export function sortEntries(entries) {
  return [...entries].sort((a, b) => a.port - b.port || (a.pid ?? -1) - (b.pid ?? -1) || a.bind.localeCompare(b.bind))
}

export const isForwardedOrService = entry => entry.via !== null || entry.knownService !== null

// 兩種「區網」刻意不同：篩選與分組要完整呈現暴露範圍，包含系統服務與轉送；
// 徽章一直顯示在寵物旁，只算使用者自己能處理的程式，否則系統服務會讓它永遠亮著。
export const isLanReachable = entry => entry.bind === 'all'
export const isOwnLanService = entry => isLanReachable(entry) && entry.ownedByCurrentUser && !isForwardedOrService(entry)

// 轉送的連接埠（容器、WSL）仍可在瀏覽器開啟，所以這裡只排除已知的系統服務。
export const isOpenable = entry => entry.ownedByCurrentUser && entry.pid !== null && entry.knownService === null
  && (entry.bind === 'loopback' || entry.bind === 'all')

// 是否受保護由宿主判斷（process_protected）；這裡只隱藏明顯不能結束的項目，避免按了才失敗。
export const isTerminable = entry => entry.ownedByCurrentUser && entry.pid !== null && entry.startedAt !== null
  && !isForwardedOrService(entry)

const watchKey = entry => `${entry.pid}:${entry.port}`

export function watchKeys(entries) {
  return new Set(entries.filter(entry => entry.pid !== null).map(watchKey))
}

// 上一輪的 key 放在 Set，目前清單逐筆查表，O(n)。
export function appearedEntries(entries, previousKeys) {
  return entries.filter(entry => entry.ownedByCurrentUser && entry.pid !== null && !previousKeys.has(watchKey(entry)))
}

function clip(value, max) {
  const characters = Array.from(value)
  return characters.length <= max ? value : `${characters.slice(0, max - 1).join('')}…`
}

export function notificationFor(fresh, capturedAt, locale) {
  const text = TEXT[locale] ?? TEXT[DEFAULT_LOCALE]
  const labels = fresh.slice(0, MAX_LISTED).map(entry => `${clip(entry.processName ?? text.unknownProcess, MAX_NAME)} :${entry.port}`)
  const more = fresh.length > MAX_LISTED ? ` +${fresh.length - MAX_LISTED}` : ''
  const room = FEED_BODY_MAX - Array.from(more).length
  return {
    title: clip(text.notify.title(fresh.length), FEED_TITLE_MAX),
    body: `${clip(labels.join(text.listSeparator), room)}${more}`,
    dedupeKey: `ports-${capturedAt}`.slice(0, FEED_DEDUPE_MAX),
  }
}

const RELATIVE_UNITS = Object.freeze([['second', 60], ['minute', 60], ['hour', 24], ['day', Infinity]])

export function formatAgo(timestamp, now, locale) {
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  let value = Math.max(0, (now - timestamp) / 1000)
  for (const [unit, size] of RELATIVE_UNITS) {
    if (value < size) return relative.format(-Math.floor(value), unit)
    value /= size
  }
  return ''
}

/**
 * 面板的自動更新排程。相鄰兩次 list 至少隔 PANEL_MIN_GAP_MS；太快的手動更新改排在間隔結束時。
 * 同一時間只有一個請求；頁面隱藏時不排程。
 */
export function createRefreshController({ list, now, setTimer, clearTimer, isHidden, onSnapshot, onError, onBusy }) {
  let timer = null
  let inFlight = null
  let lastCallAt = -Infinity
  let attempt = 0
  let stopped = false

  const cancel = () => {
    if (timer !== null) clearTimer(timer)
    timer = null
  }
  const arm = delayMs => {
    cancel()
    if (stopped || isHidden()) return
    timer = setTimer(() => {
      timer = null
      void refresh()
    }, delayMs)
  }

  async function run() {
    lastCallAt = now()
    onBusy(true)
    try {
      const snapshot = await list()
      attempt = 0
      onSnapshot(snapshot)
      arm(PANEL_REFRESH_MS)
    } catch (error) {
      const code = errorCodeOf(error)
      const behavior = ERROR_BEHAVIOR[code]
      if (behavior === 'stop') {
        stopped = true
        cancel()
        onError(code, null)
      } else {
        const delayMs = behavior === 'retry' ? backoffDelay(attempt++) : PANEL_REFRESH_MS
        onError(code, delayMs)
        arm(delayMs)
      }
    } finally {
      onBusy(false)
    }
  }

  function refresh({ manual = false } = {}) {
    if (manual) stopped = false
    if (stopped) return Promise.resolve()
    if (inFlight) return inFlight
    const waitMs = lastCallAt + PANEL_MIN_GAP_MS - now()
    if (waitMs > 0) {
      arm(waitMs)
      return Promise.resolve()
    }
    inFlight = run().finally(() => { inFlight = null })
    return inFlight
  }

  function visibilityChanged() {
    if (isHidden()) cancel()
    else if (!stopped) void refresh()
  }

  function dispose() {
    stopped = true
    cancel()
  }

  return { refresh, visibilityChanged, dispose, isStopped: () => stopped }
}

export const PREFS_KEY = 'prefs'
export const PREFS_SCHEMA_VERSION = 1
export const MAX_PINS = 50
export const MAX_IGNORES = 200
export const MAX_RULE_NAME = 64
export const PREFS_MAX_BYTES = 64 * 1024
export const RULE_KINDS = Object.freeze(['port', 'process', 'processPort'])
export const GROUP_BY = Object.freeze(['none', 'process', 'status'])
export const VIEW_FILTERS = Object.freeze(['mine', 'lan', 'openable', 'hideForwarded'])
export const MAX_COLLAPSED = 16
export const MAX_GROUP_ID = 72
export const GROUP_ROW_LIMIT = 20
/** 預設收合的分組；它們在 view.collapsed 裡代表「使用者展開了」。 */
export const DEFAULT_COLLAPSED = Object.freeze(['system'])

export function defaultPrefs() {
  return {
    schemaVersion: PREFS_SCHEMA_VERSION,
    pins: [],
    ignores: [],
    view: { mine: false, lan: false, openable: false, hideForwarded: false, groupBy: 'process', collapsed: [] },
  }
}

const isGroupId = value => typeof value === 'string' && value.length > 0 && Array.from(value).length <= MAX_GROUP_ID
  && !/[\u0000-\u001f\u007f]/.test(value)

export const isGroupCollapsed = (prefs, groupId) => DEFAULT_COLLAPSED.includes(groupId) !== prefs.view.collapsed.includes(groupId)

/** 切換分組的收合；超過上限時丟掉最早收合的，id 太長的分組只在這次開啟期間收合、不存。 */
export function toggleCollapsed(prefs, groupId) {
  const current = prefs.view.collapsed
  const collapsed = current.includes(groupId)
    ? current.filter(id => id !== groupId)
    : isGroupId(groupId) ? [...current, groupId].slice(-MAX_COLLAPSED) : current
  return { ...prefs, view: { ...prefs.view, collapsed } }
}

// 比照宿主的受保護名單：不分大小寫、去掉 Windows 的 .exe。
export function normalizeName(name) {
  return name.toLowerCase().replace(/\.exe$/, '')
}

const isPort = value => Number.isInteger(value) && value >= 1 && value <= 65535
const isRuleName = value => typeof value === 'string' && value.length > 0 && Array.from(value).length <= MAX_RULE_NAME
  && !/[\u0000-\u001f\u007f]/.test(value)

/** 一組（連接埠, 程式名稱）會命中的規則鍵，由寬到窄；兩者都有時最後一個是 processPort。 */
function matchKeys(port, name) {
  const keys = port === null ? [] : [`port:${port}`]
  if (!name) return keys
  const normalized = normalizeName(name)
  keys.push(`process:${normalized}`)
  if (port !== null) keys.push(`processPort:${normalized}:${port}`)
  return keys
}

const RULE_PARTS = {
  port: rule => [rule.port, null],
  process: rule => [null, rule.name],
  processPort: rule => [rule.port, rule.name],
}

/** 規則本身與涵蓋它的較寬規則的鍵；用在服務已經不在、沒有項目可比對的時候。 */
function ruleMatchKeys(rule) {
  return matchKeys(...RULE_PARTS[rule.kind](rule))
}

export function ruleKey(rule) {
  return ruleMatchKeys(rule).at(-1)
}

/** 由不可信任的值重建一條規則；不合法回 null。 */
export function sanitizeRule(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.hasOwn(raw, 'kind')) return null
  const { kind } = raw
  const port = Object.hasOwn(raw, 'port') ? raw.port : undefined
  const name = Object.hasOwn(raw, 'name') ? raw.name : undefined
  if (kind === 'port' && isPort(port)) return { kind, port }
  if (kind === 'process' && isRuleName(name)) return { kind, name }
  if (kind === 'processPort' && isRuleName(name) && isPort(port)) return { kind, name, port }
  return null
}

function sanitizeRules(raw, max) {
  if (raw === undefined) return { rules: [], dropped: 0 }
  if (!Array.isArray(raw)) return { rules: [], dropped: 1 }
  const seen = new Set()
  const rules = []
  let dropped = 0
  for (const item of raw) {
    const rule = sanitizeRule(item)
    const key = rule && ruleKey(rule)
    if (!rule || seen.has(key) || rules.length >= max) {
      dropped += 1
      continue
    }
    seen.add(key)
    rules.push(rule)
  }
  return { rules, dropped }
}

/**
 * 讀取時一律重建，不信任存下來的值。
 * readOnly：資料來自較新的 schema，用預設值顯示且不可寫回，避免降版後覆蓋新版資料。
 */
export function sanitizePrefs(raw) {
  const prefs = defaultPrefs()
  if (raw === undefined || raw === null) return { prefs, dropped: 0, readOnly: false }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { prefs, dropped: 1, readOnly: false }
  const version = Object.hasOwn(raw, 'schemaVersion') ? raw.schemaVersion : undefined
  if (Number.isInteger(version) && version > PREFS_SCHEMA_VERSION) return { prefs, dropped: 0, readOnly: true }
  if (version !== PREFS_SCHEMA_VERSION) return { prefs, dropped: 1, readOnly: false }

  const pins = sanitizeRules(Object.hasOwn(raw, 'pins') ? raw.pins : undefined, MAX_PINS)
  const ignores = sanitizeRules(Object.hasOwn(raw, 'ignores') ? raw.ignores : undefined, MAX_IGNORES)
  prefs.pins = pins.rules
  prefs.ignores = ignores.rules
  let dropped = pins.dropped + ignores.dropped

  const view = Object.hasOwn(raw, 'view') ? raw.view : undefined
  if (view !== undefined) {
    if (!view || typeof view !== 'object' || Array.isArray(view)) dropped += 1
    else {
      for (const filter of VIEW_FILTERS) {
        if (!Object.hasOwn(view, filter)) continue
        if (typeof view[filter] === 'boolean') prefs.view[filter] = view[filter]
        else dropped += 1
      }
      if (Object.hasOwn(view, 'groupBy')) {
        if (GROUP_BY.includes(view.groupBy)) prefs.view.groupBy = view.groupBy
        else dropped += 1
      }
      if (Object.hasOwn(view, 'collapsed')) {
        if (!Array.isArray(view.collapsed)) dropped += 1
        else {
          const kept = [...new Set(view.collapsed.filter(isGroupId))].slice(-MAX_COLLAPSED)
          dropped += view.collapsed.length - kept.length
          prefs.view.collapsed = kept
        }
      }
    }
  }
  return { prefs, dropped, readOnly: false }
}

export function serializePrefs(prefs) {
  const json = JSON.stringify({
    schemaVersion: PREFS_SCHEMA_VERSION,
    pins: prefs.pins,
    ignores: prefs.ignores,
    view: prefs.view,
  })
  return { value: JSON.parse(json), bytes: new TextEncoder().encode(json).length }
}

/** 一個項目會被哪些規則鍵命中；其他使用者的程序沒有名稱，只有連接埠規則。 */
export function entryRuleKeys(entry) {
  return matchKeys(entry.port, entry.processName)
}

export function rulesFor(entry, kinds = RULE_KINDS) {
  return kinds
    .filter(kind => kind === 'port' || entry.processName)
    .map(kind => (kind === 'port' ? { kind, port: entry.port }
      : kind === 'process' ? { kind, name: entry.processName }
        : { kind, name: entry.processName, port: entry.port }))
}

export function ruleLabel(rule, locale) {
  const text = (TEXT[locale] ?? TEXT[DEFAULT_LOCALE]).organize
  switch (rule.kind) {
    case 'port': return `:${rule.port}`
    case 'process': return `${rule.name}（${text.allPorts}）`
    default: return `${rule.name} :${rule.port}`
  }
}

function hits(keys, set) {
  return keys.some(key => set.has(key))
}

export function isIgnored(entry, ignoreKeys) {
  return hits(entryRuleKeys(entry), ignoreKeys)
}

export function addRule(prefs, list, rule) {
  const max = list === 'pins' ? MAX_PINS : MAX_IGNORES
  const key = ruleKey(rule)
  if (prefs[list].some(existing => ruleKey(existing) === key)) return { prefs, added: false, full: false }
  if (prefs[list].length >= max) return { prefs, added: false, full: true }
  return { prefs: { ...prefs, [list]: [...prefs[list], rule] }, added: true, full: false }
}

export function removeRules(prefs, list, keys) {
  const drop = new Set(keys)
  return { ...prefs, [list]: prefs[list].filter(rule => !drop.has(ruleKey(rule))) }
}

function matchesFilters(entry, view) {
  if (view.mine && !entry.ownedByCurrentUser) return false
  if (view.lan && !isLanReachable(entry)) return false
  if (view.openable && !isOpenable(entry)) return false
  if (view.hideForwarded && isForwardedOrService(entry)) return false
  return true
}

function matchesQuery(fields, query) {
  return query === '' || fields.some(field => field !== null && field !== undefined && String(field).toLowerCase().includes(query))
}

/**
 * 搜尋、篩選、分組；每筆項目只查一次 Set，O(n)。
 * 忽略優先於釘選；釘選的項目與「未在執行」列不受篩選影響，只受搜尋影響。
 */
export function organize(entries, prefs, rawQuery, locale) {
  const text = (TEXT[locale] ?? TEXT[DEFAULT_LOCALE]).organize
  const query = rawQuery.trim().toLowerCase()
  const ignoreKeys = new Set(prefs.ignores.map(ruleKey))
  const pinKeys = new Set(prefs.pins.map(ruleKey))
  const pinned = []
  const rest = []
  let ignored = 0

  for (const entry of sortEntries(entries)) {
    const keys = entryRuleKeys(entry)
    if (hits(keys, ignoreKeys)) {
      ignored += 1
      continue
    }
    if (!matchesQuery([entry.port, entry.processName, entry.pid, entry.knownService], query)) continue
    const isPinned = hits(keys, pinKeys)
    if (isPinned) pinned.push({ type: 'entry', key: entryKey(entry), entry, pinned: true })
    else if (matchesFilters(entry, prefs.view)) rest.push({ type: 'entry', key: entryKey(entry), entry, pinned: false })
  }

  for (const rule of stoppedPins(prefs.pins, runningPinKeys(entries, prefs.pins), ignoreKeys)) {
    if (matchesQuery([rule.port, rule.name], query)) pinned.push({ type: 'absent', key: `absent:${ruleKey(rule)}`, rule })
  }

  const groups = []
  if (pinned.length > 0) groups.push({ id: 'pinned', title: text.pinnedGroup, items: pinned })
  switch (prefs.view.groupBy) {
    case 'process': {
      const byName = new Map()
      const system = []
      for (const item of rest) {
        if (!item.entry.ownedByCurrentUser || isForwardedOrService(item.entry)) {
          system.push(item)
          continue
        }
        const name = item.entry.processName
        const id = name === null ? 'process:-' : `process:${normalizeName(name)}`
        if (!byName.has(id)) byName.set(id, { id, title: name ?? (TEXT[locale] ?? TEXT[DEFAULT_LOCALE]).unknownProcess, items: [] })
        byName.get(id).items.push(item)
      }
      groups.push(...[...byName.values()].sort((a, b) => a.title.localeCompare(b.title, locale)))
      if (system.length > 0) groups.push({ id: 'system', title: text.systemGroup, items: system })
      break
    }
    case 'status': {
      const lan = rest.filter(item => isLanReachable(item.entry))
      const other = rest.filter(item => !isLanReachable(item.entry))
      if (lan.length > 0) groups.push({ id: 'lan', title: text.lanGroup, items: lan })
      if (other.length > 0) groups.push({ id: 'other', title: text.otherGroup, items: other })
      break
    }
    default:
      if (rest.length > 0) groups.push({ id: 'all', title: pinned.length > 0 ? text.otherGroup : null, items: rest })
  }

  const shown = groups.reduce((sum, group) => sum + group.items.filter(item => item.type === 'entry').length, 0)
  return { groups, shown, total: entries.length, ignored }
}

/**
 * 依序寫入設定，連續變更合併成最後一份；寫入失敗時回報最後一份成功存下的設定，讓畫面還原。
 */
export function createPrefsWriter({ write, onError }) {
  let saved = null
  let pending = null
  let running = null

  async function drain() {
    while (pending !== null) {
      const next = pending
      pending = null
      try {
        await write(next)
        saved = next
      } catch (error) {
        pending = null
        onError(errorCodeOf(error), saved)
      }
    }
  }

  return {
    baseline(prefs) { saved = prefs },
    save(prefs) {
      pending = prefs
      if (!running) running = drain().finally(() => { running = null })
      return running
    },
    idle: () => running ?? Promise.resolve(),
  }
}

export const COMMANDS = Object.freeze({ snooze: 'snooze-hour', resume: 'resume-notifications' })
export const SNOOZE_MS = 60 * 60 * 1000
export const BADGE_TEXT_MAX = 6
export const LANGUAGE_SETTINGS = Object.freeze(['auto', 'zh-TW', 'en-US'])

/** 與 plugin.json 的 contributes.settings 一致；測試逐欄比對。 */
export const SETTINGS = deepFreeze({
  language: { type: 'string', enum: LANGUAGE_SETTINGS, default: 'auto' },
  pollSeconds: { type: 'number', minimum: WORKER_POLL_SECONDS, maximum: 600, default: 60 },
  notifyNewServices: { type: 'boolean', default: true },
  notifyPinnedStopped: { type: 'boolean', default: true },
  badgePinnedStopped: { type: 'boolean', default: true },
  badgeLan: { type: 'boolean', default: false },
})

export function defaultSettings() {
  return Object.fromEntries(Object.entries(SETTINGS).map(([key, definition]) => [key, definition.default]))
}

/** 宿主已驗證過 schema，這裡仍逐欄重建；不合法的值退回預設值並計數。 */
export function sanitizeSettings(raw) {
  const settings = defaultSettings()
  let invalid = 0
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { settings, invalid: raw === undefined || raw === null ? 0 : 1 }
  for (const [key, definition] of Object.entries(SETTINGS)) {
    if (!Object.hasOwn(raw, key)) continue
    const value = raw[key]
    const valid = definition.type === 'boolean' ? typeof value === 'boolean'
      : definition.type === 'number' ? Number.isFinite(value) && value >= definition.minimum && value <= definition.maximum
        : definition.enum.includes(value)
    if (valid) settings[key] = definition.type === 'number' ? Math.round(value) : value
    else invalid += 1
  }
  return { settings, invalid }
}

export function resolveLocale(language, systemLanguage) {
  return language === 'zh-TW' || language === 'en-US' ? language : pickLocale(systemLanguage)
}

export function formatCount(count) {
  return count > 9 ? '9+' : String(count)
}

export function ruleIgnored(rule, ignoreKeys) {
  return hits(ruleMatchKeys(rule), ignoreKeys)
}

/** 目前有項目在執行的釘選規則鍵；比對全部項目，不看 pid，程式重啟不算停止。 */
export function runningPinKeys(entries, pins) {
  const pinKeys = new Set(pins.map(ruleKey))
  const running = new Set()
  for (const entry of entries) for (const key of entryRuleKeys(entry)) if (pinKeys.has(key)) running.add(key)
  return running
}

export function stoppedPins(pins, running, ignoreKeys) {
  return pins.filter(rule => !running.has(ruleKey(rule)) && !ruleIgnored(rule, ignoreKeys))
}

export function lanCount(entries, ignoreKeys) {
  return entries.filter(entry => isOwnLanService(entry) && !isIgnored(entry, ignoreKeys)).length
}

export function badgeFor({ stopped, lan }, settings, locale) {
  const text = (TEXT[locale] ?? TEXT[DEFAULT_LOCALE]).badge
  if (settings.badgePinnedStopped && stopped > 0) return { text: text.stopped(formatCount(stopped)), tone: 'warning' }
  if (settings.badgeLan && lan > 0) return { text: text.lan(formatCount(lan)), tone: 'warning' }
  return null
}

export function stoppedNotificationFor(rules, capturedAt, locale) {
  const text = TEXT[locale] ?? TEXT[DEFAULT_LOCALE]
  const labels = rules.slice(0, MAX_LISTED).map(rule => clip(ruleLabel(rule, locale), MAX_NAME + 8))
  const more = rules.length > MAX_LISTED ? ` +${rules.length - MAX_LISTED}` : ''
  const room = FEED_BODY_MAX - Array.from(more).length
  return {
    title: clip(text.notify.stoppedTitle(rules.length), FEED_TITLE_MAX),
    body: `${clip(labels.join(text.listSeparator), room)}${more}`,
    dedupeKey: `ports-stopped-${capturedAt}`.slice(0, FEED_DEDUPE_MAX),
  }
}

/** 暫停通知只存在記憶體；到期（含剛好到期）即恢復。 */
export function createSnooze(now) {
  let until = null
  return {
    snooze() { until = now() + SNOOZE_MS; return until },
    resume() { until = null },
    until() {
      if (until !== null && now() >= until) until = null
      return until
    },
  }
}
