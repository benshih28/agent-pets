import {
  PARSER_VERSION,
  AI_GROUPS,
  SOURCE_DEFINITIONS,
  compareVersions,
  isGithubReleasePath,
  MAX_RETIREMENTS,
  localDateKey,
  packUpdates,
  parseSource,
  parseXProfile,
  parseXSelfReplies,
  sortUpdates,
  truncate,
  unpackUpdates,
  withVersionComparisons,
} from './core.js'

export { compareVersions }

const STATE_KEY = 'radar-state'
// 設定關掉、還沒套用的 AI，另存一份：同步結束前停用外掛時，重啟後仍知道它要當成重新打開。
const TURNED_OFF_KEY = 'radar-turned-off'
// 6：updates 以 packUpdates 的精簡格式存成 packedUpdates，knownIds 只存不在 updates 裡的識別碼。
const STATE_SCHEMA_VERSION = 6
const HEARTBEAT_SECONDS = 300
// 總數上限是各來源 maxItems 的和：每個來源已自己設限，總數不能在 fitStateToMessageBudget 整版捨棄 Claude Code 舊版本之前，
// 先把其他來源較舊的項目砍掉。
const MAX_UPDATES = SOURCE_DEFINITIONS.reduce((total, definition) => total + definition.maxItems, 0)
// 已不在 updates 裡、但仍要記得以免重發通知的識別碼上限；目前的 updates 本身一律算已知。
const MAX_EXTRA_KNOWN_IDS = 800
const MAX_KNOWN_IDS = MAX_UPDATES + MAX_EXTRA_KNOWN_IDS
// 面板訊息上限是 256 KB（PLUGIN_UI_MESSAGE_MAX_BYTES）；超過時 postMessage 會被拒絕、面板整片空白，所以預留餘裕。
const STATE_MESSAGE_BUDGET_BYTES = 230 * 1024
const MAX_CONVERSATION_LOOKUPS = 5
const RETRY_DELAYS_SECONDS = Object.freeze([300, 900, 1800, 3600])
// X 要求登入不是暫時性錯誤，頻繁重試只會多打 X；手動重試仍會立刻讀取。
const X_LOGIN_REQUIRED_RETRY_SECONDS = 6 * 60 * 60
const SOURCE_BY_ID = new Map(SOURCE_DEFINITIONS.map(source => [source.id, source]))
const CODEX_RESET_STATUS_URL = 'https://codex-resets.com/api/v1/status'
const OBSERVED_RESET_DEDUPE_MS = 12 * 60 * 60 * 1000
const AI_GROUP_IDS = new Set(AI_GROUPS.map(group => group.id))

function isoNow(now) {
  return new Date(now()).toISOString()
}

function errorCode(error) {
  const value = error && typeof error === 'object'
    ? (typeof error.code === 'string' ? error.code : typeof error.message === 'string' ? error.message : '')
    : ''
  return /^[a-z0-9_]{3,64}$/.test(value) ? value : 'source_unavailable'
}

function isIsoDateTime(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function isCodexResetIsoDateTime(value) {
  if (typeof value !== 'string' || value.length > 40) return false
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value)
  if (!match) return false
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, , , , offsetHourText, offsetMinuteText] = match
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  const calendarDate = new Date(Date.UTC(year, month - 1, day))
  if (calendarDate.getUTCFullYear() !== year || calendarDate.getUTCMonth() !== month - 1 || calendarDate.getUTCDate() !== day
    || Number(hourText) > 23 || Number(minuteText) > 59 || Number(secondText) > 59
    || (offsetHourText !== undefined && (Number(offsetHourText) > 23 || Number(offsetMinuteText) > 59))) return false
  return Number.isFinite(Date.parse(value))
}

function validCodexResetId(value) {
  return typeof value === 'string' && /^(?:\d{1,20}|observed-\d{1,20})$/.test(value)
}

function safeAnnouncementUrl(value) {
  if (typeof value !== 'string' || value.length > 256) return null
  try {
    const url = new URL(value)
    const xProfile = SOURCE_DEFINITIONS.find(source => source.kind === 'x-public-profile')
    const username = xProfile?.username?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return url.protocol === 'https:' && url.hostname === 'x.com' && !url.port && !url.username && !url.password
      && !url.search && !url.hash && username && new RegExp(`^/${username}/status/\\d{1,19}$`).test(url.pathname)
      ? url.href
      : null
  } catch {
    return null
  }
}

function normalizeStoredCodexReset(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !value.latestReset || typeof value.latestReset !== 'object' || Array.isArray(value.latestReset)
    || !validCodexResetId(value.latestReset.id)
    || typeof value.latestReset.resetType !== 'string' || !/^[A-Za-z-]{1,32}$/.test(value.latestReset.resetType)
    || !isCodexResetIsoDateTime(value.latestReset.announcedAt)
    || typeof value.latestReset.text !== 'string' || value.latestReset.text.length > 280
    || !Number.isSafeInteger(value.stats?.total) || value.stats.total < 0 || value.stats.total > 10_000_000
    || !isCodexResetIsoDateTime(value.stats?.lastResetAt)) return null
  const scheduledAt = value.scheduledReset?.at
  const sourceUrl = safeAnnouncementUrl(value.latestReset.sourceUrl)
  return {
    latestReset: {
      id: value.latestReset.id,
      resetType: value.latestReset.resetType.toLowerCase(),
      announcedAt: value.latestReset.announcedAt,
      text: value.latestReset.text,
      ...(sourceUrl ? { sourceUrl } : {}),
    },
    scheduledReset: value.scheduledReset && isCodexResetIsoDateTime(scheduledAt) ? { at: scheduledAt } : null,
    stats: { total: value.stats.total, lastResetAt: value.stats.lastResetAt },
  }
}

function scheduledResetFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  for (const key of ['at', 'scheduled_at', 'reset_at', 'announced_at']) {
    const at = value[key]
    if (isCodexResetIsoDateTime(at)) return { at }
  }
  return null
}

export function parseCodexResetsStatus(input, now = Date.now()) {
  let value = input
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return null }
  }
  const data = value && typeof value === 'object' && !Array.isArray(value) ? value.data : null
  const latest = data && typeof data === 'object' && !Array.isArray(data) ? data.latest_reset : null
  const stats = data && typeof data === 'object' && !Array.isArray(data) ? data.stats : null
  if (!latest || typeof latest !== 'object' || Array.isArray(latest)
    || !validCodexResetId(latest.id)
    || typeof latest.reset_type !== 'string' || !/^[A-Za-z-]{1,32}$/.test(latest.reset_type)
    || !isCodexResetIsoDateTime(latest.announced_at)
    || typeof latest.text !== 'string' || latest.text.length > 10_000
    || !stats || typeof stats !== 'object' || Array.isArray(stats)
    || !Number.isSafeInteger(stats.total) || stats.total < 0 || stats.total > 10_000_000
    || !isCodexResetIsoDateTime(stats.last_reset_at)
    || (stats.days_since_last !== undefined && (!Number.isFinite(stats.days_since_last) || stats.days_since_last < 0 || stats.days_since_last > 100_000))
    || (stats.avg_interval_days !== undefined && (!Number.isFinite(stats.avg_interval_days) || stats.avg_interval_days < 0 || stats.avg_interval_days > 100_000))) return null
  const source = latest.source && typeof latest.source === 'object' && !Array.isArray(latest.source) ? latest.source : null
  if (source && ((source.type !== undefined && !['x_post', 'observed'].includes(source.type))
    || (source.author !== undefined && (typeof source.author !== 'string' || source.author.length > 80)))) return null
  const sourceUrl = safeAnnouncementUrl(source?.url)
  return normalizeStoredCodexReset({
    latestReset: {
      id: latest.id,
      resetType: latest.reset_type.toLowerCase(),
      announcedAt: latest.announced_at,
      text: latest.text.slice(0, 280),
      ...(sourceUrl ? { sourceUrl } : {}),
    },
    scheduledReset: scheduledResetFrom(data.scheduled_reset),
    stats: { total: stats.total, lastResetAt: stats.last_reset_at },
  })
}

function sameObservedReset(left, right) {
  if (!left || !right || (!left.id.startsWith('observed-') && !right.id.startsWith('observed-'))) return false
  return Math.abs(Date.parse(left.announcedAt) - Date.parse(right.announcedAt)) <= OBSERVED_RESET_DEDUPE_MS
}

function shouldNotifyCodexReset(previous, next, lastNotified) {
  if (!previous || !next || previous.latestReset.id === next.latestReset.id) return false
  if (sameObservedReset(previous.latestReset, next.latestReset)) return false
  if (lastNotified && (lastNotified.id === next.latestReset.id || sameObservedReset(lastNotified, next.latestReset))) return false
  return true
}

function resetTypeLabel(value) {
  return ({ regular: '定期重設', manual: '手動重設', emergency: '緊急重設', scheduled: '排定重設', observed: '觀測到重設' })[value] ?? '重設'
}

function isSafeSourceUrl(definition, value) {
  if (typeof value !== 'string' || value.length > 500) return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return false
    if (definition.kind === 'x-public-profile') {
      const username = definition.username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return url.hostname === 'x.com' && !url.port && new RegExp(`^/${username}/status/\\d{1,19}$`).test(url.pathname) && !url.search
    }
    if (definition.kind === 'github-releases') return url.hostname === 'github.com' && isGithubReleasePath(definition.repo, url.pathname)
    const expected = new URL(definition.publicUrl)
    return url.hostname === expected.hostname && url.pathname.startsWith(expected.pathname)
  } catch {
    return false
  }
}

function isStoredRetirement(value) {
  return Boolean(value) && typeof value === 'object'
    && typeof value.model === 'string' && value.model.length > 0 && value.model.length <= 120
    && (value.date === null || /^\d{4}-\d{2}-\d{2}$/.test(value.date))
    && (value.replacement === null || (typeof value.replacement === 'string' && value.replacement.length <= 120))
}

function isStoredUpdate(value) {
  if (!value || typeof value !== 'object') return false
  const definition = SOURCE_BY_ID.get(value.sourceId)
  return Boolean(definition)
    && typeof value.id === 'string' && value.id.length <= 80
    && value.provider === definition.provider && value.product === definition.product
    && ['new-model', 'feature', 'developer-tool', 'api-change'].includes(value.category)
    && ['added', 'improved', 'fixed', 'deprecated', 'removed'].includes(value.changeType)
    && typeof value.title === 'string' && value.title.length <= 180
    && typeof value.summary === 'string' && value.summary.length <= 700
    && (value.publishedAt === null || /^\d{4}-\d{2}-\d{2}$/.test(value.publishedAt))
    && (value.publishedAtTime === undefined || isIsoDateTime(value.publishedAtTime))
    && (value.version == null || (typeof value.version === 'string' && value.version.length <= 80))
    && (value.previousVersion === undefined || (typeof value.previousVersion === 'string' && value.previousVersion.length <= 80))
    && (value.postKind === undefined || ['root', 'self-reply'].includes(value.postKind))
    && (value.replyToId === undefined || /^x-\d{1,19}$/.test(value.replyToId))
    && (value.position === undefined || (Number.isSafeInteger(value.position) && value.position >= 0 && value.position < 1000))
    && (value.retirements === undefined || (Array.isArray(value.retirements) && value.retirements.length <= MAX_RETIREMENTS && value.retirements.every(isStoredRetirement)))
    && isSafeSourceUrl(definition, value.sourceUrl)
}

function emptySource(definition) {
  return {
    id: definition.id,
    label: definition.label,
    provider: definition.provider,
    ai: definition.ai,
    ...(definition.username ? { username: definition.username } : {}),
    status: 'idle',
    itemCount: 0,
    publicUrl: definition.publicUrl,
    intervalSec: definition.intervalSec,
    failures: 0,
    nextAttemptAt: null,
  }
}

// parserChanged：存檔是用別版解析規則存的。不沿用 validators（否則上游沒變時回 304，一直留著舊規則的結果），
// 也不等下次讀取時間，啟動時就重新讀。
function normalizeSource(value, definition, itemCount, parserChanged) {
  const status = ['idle', 'loading', 'ok', 'stale', 'error'].includes(value?.status) ? value.status : 'idle'
  const validators = parserChanged ? null : normalizeValidators(value?.validators)
  return {
    ...emptySource(definition),
    status: status === 'loading' ? 'stale' : status,
    itemCount,
    failures: Number.isSafeInteger(value?.failures) ? Math.max(0, Math.min(20, value.failures)) : 0,
    nextAttemptAt: !parserChanged && isIsoDateTime(value?.nextAttemptAt) ? value.nextAttemptAt : null,
    ...(isIsoDateTime(value?.fetchedAt) ? { fetchedAt: value.fetchedAt } : {}),
    ...(typeof value?.error === 'string' && /^[a-z0-9_]{3,64}$/.test(value.error) ? { error: value.error } : {}),
    ...(validators ? { validators } : {}),
  }
}

function normalizeValidators(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const validators = {}
  if (typeof value.etag === 'string' && value.etag.length > 0 && value.etag.length <= 256 && /^[\x20-\x7e]+$/.test(value.etag)) {
    validators.etag = value.etag
  }
  if (typeof value.lastModified === 'string' && value.lastModified.length > 0 && value.lastModified.length <= 256 && /^[\x20-\x7e]+$/.test(value.lastModified)) {
    validators.lastModified = value.lastModified
  }
  return Object.keys(validators).length ? validators : null
}

function responseValidators(headers) {
  return normalizeValidators({ etag: headers?.etag, lastModified: headers?.['last-modified'] })
}

// 使用者在插件設定關掉的 AI；至少要留一組，所以全部關掉的值視為沒有關掉任何一組。
function normalizeDisabledAi(value) {
  if (!Array.isArray(value)) return []
  const disabled = [...new Set(value.filter(id => AI_GROUP_IDS.has(id)))]
  return disabled.length < AI_GROUPS.length ? disabled : []
}

// 設定表單擋不住全部關掉；全部關掉時照常全部顯示，並讓面板說明原因。
export function aiSettingsFrom(settings) {
  const disabled = AI_GROUPS.filter(group => settings?.[group.settingKey] === false).map(group => group.id)
  return disabled.length < AI_GROUPS.length ? { disabledAi: disabled, aiSettingsAllOff: false } : { disabledAi: [], aiSettingsAllOff: true }
}

function isSourceEnabled(state, definition) {
  return !state.disabledAi.includes(definition.ai)
}

function emptyState() {
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    parserVersion: PARSER_VERSION,
    disabledAi: [],
    aiSettingsAllOff: false,
    sources: SOURCE_DEFINITIONS.map(emptySource),
    updates: [],
    codexReset: null,
    lastNotifiedCodexReset: null,
    knownIds: [],
    baselineSourceIds: [],
    lastCheckedAt: null,
    lastSuccessAt: null,
  }
}

function normalizeStoredState(value, now) {
  if (!value || typeof value !== 'object' || ![1, 2, 3, 4, 5, 6].includes(value.schemaVersion)) return null
  const storedUpdates = Array.isArray(value.updates) ? value.updates : unpackUpdates(value.packedUpdates)
  const rawUpdates = storedUpdates.filter(isStoredUpdate)
  const today = localDateKey(new Date(now()), Intl.DateTimeFormat().resolvedOptions().timeZone)
  const xSourceId = SOURCE_DEFINITIONS.find(source => source.kind === 'x-public-profile')?.id
  const acceptedUpdates = rawUpdates.filter(update => update.sourceId !== xSourceId || update.publishedAt === today)
  const acceptedXIds = new Set(acceptedUpdates.filter(update => update.sourceId === xSourceId).map(update => update.id))
  const updates = withVersionComparisons(acceptedUpdates).slice(0, MAX_UPDATES)
  const rawSources = value.schemaVersion === 1 ? [value.source] : value.sources
  const sources = SOURCE_DEFINITIONS.map((definition) => {
    const stored = Array.isArray(rawSources) ? rawSources.find(source => source?.id === definition.id) : null
    return normalizeSource(stored, definition, updates.filter(update => update.sourceId === definition.id).length, value.parserVersion !== PARSER_VERSION)
  })
  const storedKnownIds = Array.isArray(value.knownIds)
    ? value.knownIds.filter(id => typeof id === 'string' && id.length <= 80
      && (!/^x-\d{1,19}$/.test(id) || acceptedXIds.has(id)))
    : []
  // 第 6 版起 knownIds 不重複存 updates 的識別碼；舊版本兩邊都有，合併後結果相同。
  const knownIds = [...new Set([...updates.map(update => update.id), ...storedKnownIds])].slice(0, MAX_KNOWN_IDS)
  const baselineSourceIds = value.schemaVersion === 1
    ? (knownIds.length ? ['openai-api'] : [])
    : (Array.isArray(value.baselineSourceIds)
        ? value.baselineSourceIds.filter(id => SOURCE_BY_ID.has(id)).slice(0, SOURCE_DEFINITIONS.length)
        : [])
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    parserVersion: PARSER_VERSION,
    disabledAi: normalizeDisabledAi(value.disabledAi),
    aiSettingsAllOff: value.aiSettingsAllOff === true,
    sources,
    updates,
    codexReset: normalizeStoredCodexReset(value.codexReset),
    lastNotifiedCodexReset: value.lastNotifiedCodexReset
      && validCodexResetId(value.lastNotifiedCodexReset.id)
      && isCodexResetIsoDateTime(value.lastNotifiedCodexReset.announcedAt)
      ? { id: value.lastNotifiedCodexReset.id, announcedAt: value.lastNotifiedCodexReset.announcedAt }
      : null,
    knownIds,
    baselineSourceIds,
    lastCheckedAt: isIsoDateTime(value.lastCheckedAt) ? value.lastCheckedAt : null,
    lastSuccessAt: isIsoDateTime(value.lastSuccessAt) ? value.lastSuccessAt : null,
  }
}

function sourceUpdates(state, sourceId) {
  return state.updates.filter(update => update.sourceId === sourceId)
}

function cachedSourceUpdates(state, definition, now) {
  const updates = sourceUpdates(state, definition.id)
  if (definition.kind !== 'x-public-profile') return updates
  const today = localDateKey(new Date(now()), Intl.DateTimeFormat().resolvedOptions().timeZone)
  return updates.filter(update => update.publishedAt === today)
}

function retryAfterDelaySeconds(value, nowMs) {
  if (typeof value !== 'string' || value.length > 256) return null
  const header = value.trim()
  let seconds
  if (/^\d+$/.test(header)) {
    const digits = header.replace(/^0+(?=\d)/, '')
    seconds = digits.length > 5 ? 6 * 60 * 60 : Number(digits)
  } else {
    const weekday = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)'
    const longWeekday = '(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)'
    const month = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)'
    const isHttpDate = new RegExp(`^(?:${weekday}, \\d{2} ${month} \\d{4} \\d{2}:\\d{2}:\\d{2} GMT|${longWeekday}, \\d{2}-${month}-\\d{2} \\d{2}:\\d{2}:\\d{2} GMT|${weekday} ${month} [ \\d]\\d \\d{2}:\\d{2}:\\d{2} \\d{4})$`).test(header)
    if (!isHttpDate) return null
    const retryAt = Date.parse(header)
    if (!Number.isFinite(retryAt)) return null
    seconds = Math.ceil((retryAt - nowMs) / 1000)
  }
  if (!Number.isFinite(seconds)) return null
  return Math.min(6 * 60 * 60, Math.max(60, Math.ceil(seconds)))
}

async function fetchSource(api, definition, now, validators, hasCachedData, isCancelled = () => false) {
  const sourceUrl = definition.kind === 'codex-reset-status' ? CODEX_RESET_STATUS_URL : definition.url
  const headers = { accept: definition.kind === 'x-public-profile' ? 'text/html,application/xhtml+xml;q=0.9' : definition.kind === 'codex-reset-status' ? 'application/json' : 'text/markdown,application/json;q=0.9,text/plain;q=0.8' }
  const safeValidators = hasCachedData ? normalizeValidators(validators) : null
  if (safeValidators?.etag) headers['if-none-match'] = safeValidators.etag
  if (safeValidators?.lastModified) headers['if-modified-since'] = safeValidators.lastModified
  const response = await api.net.fetch(sourceUrl, {
    headers,
  })
  if (response.status === 304) return { notModified: true }
  if (response.status < 200 || response.status >= 300 || typeof response.body !== 'string') {
    const rateLimited = response.status === 429 || response.status === 503
    throw Object.assign(new Error(rateLimited ? 'source_rate_limited' : 'source_http_error'), {
      code: rateLimited ? 'source_rate_limited' : 'source_http_error',
      ...(typeof response.headers?.['retry-after'] === 'string' ? { retryAfter: response.headers['retry-after'] } : {}),
    })
  }
  const receivedValidators = responseValidators(response.headers)
  if (definition.kind === 'codex-reset-status') {
    const status = parseCodexResetsStatus(response.body, now())
    if (!status) throw Object.assign(new Error('source_format_changed'), { code: 'source_format_changed' })
    return { value: status, validators: receivedValidators }
  }
  if (definition.kind !== 'x-public-profile') {
    const updates = parseSource(definition, response.body)
    if (updates.length === 0) throw Object.assign(new Error('source_format_changed'), { code: 'source_format_changed' })
    return { value: updates, validators: receivedValidators }
  }

  const currentTime = new Date(now())
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const roots = parseXProfile(response.body, { now: currentTime, timeZone })
  const replies = []
  for (const root of roots.slice(0, MAX_CONVERSATION_LOOKUPS)) {
    // 讀主頁期間關掉了這個 AI：不再發出貼文詳情請求，結果由呼叫端捨棄。
    if (isCancelled()) break
    try {
      const rootId = root.id.slice(2)
      const detail = await api.net.fetch(`https://x.com/${definition.username}/status/${rootId}`, {
        headers: { accept: 'text/html,application/xhtml+xml;q=0.9' },
      })
      if (detail.status >= 200 && detail.status < 300 && typeof detail.body === 'string') {
        replies.push(...parseXSelfReplies(detail.body, { rootId, now: currentTime, timeZone }))
      }
    } catch {
      // A changed conversation page must not hide a valid profile post.
    }
  }
  return {
    value: sortUpdates([...new Map([...roots, ...replies].map(update => [update.id, update])).values()]).slice(0, definition.maxItems),
    validators: receivedValidators,
  }
}

// 寫進 storage 的形式。storage.set 與面板訊息都受 256 KB 上限，所以預算以這個（較大的）形式計算。
export function storedStateFor(state) {
  const { updates = [], knownIds = [], ...rest } = state
  const currentIds = new Set(updates.map(update => update.id))
  return {
    ...rest,
    packedUpdates: packUpdates(updates),
    knownIds: knownIds.filter(id => !currentIds.has(id)).slice(0, MAX_EXTRA_KNOWN_IDS),
  }
}

// 面板不需要通知用的 knownIds。
export function panelStateFor(state) {
  const { knownIds: _knownIds, ...rest } = storedStateFor(state)
  return rest
}

function stateBytes(state) {
  return new TextEncoder().encode(JSON.stringify({ type: 'radar:state', state: storedStateFor(state) })).byteLength
}

// 以版本數計的來源（Claude Code）先整版捨棄最舊的版本，至少留最新一版；這樣其他來源的舊項目不會被它擠掉。
function withoutOldestRelease(updates) {
  for (const definition of SOURCE_DEFINITIONS) {
    if (!definition.trimByRelease) continue
    const versions = [...new Set(updates.filter(update => update.sourceId === definition.id && update.version)
      .map(update => update.version))]
    if (versions.length < 2) continue
    const oldest = versions.sort(compareVersions)[0]
    return updates.filter(update => update.sourceId !== definition.id || update.version !== oldest)
  }
  return null
}

// 放不進面板訊息時先整版捨棄版本來源的舊版本，仍放不下才從最舊的項目開始捨棄；X 貼文只保留當天內容，通常已在最前面。
export function fitStateToMessageBudget(state) {
  let updates = state.updates
  while (stateBytes({ ...state, updates }) > STATE_MESSAGE_BUDGET_BYTES) {
    const trimmed = withoutOldestRelease(updates)
    if (!trimmed) break
    updates = trimmed
  }
  while (updates.length > 0 && stateBytes({ ...state, updates }) > STATE_MESSAGE_BUDGET_BYTES) {
    updates = updates.slice(0, Math.max(0, updates.length - Math.max(1, Math.ceil(updates.length / 20))))
  }
  if (updates === state.updates) return state
  return {
    ...state,
    updates,
    sources: state.sources.map(source => (source.id === 'codex-resets'
      ? source
      : { ...source, itemCount: updates.filter(update => update.sourceId === source.id).length })),
  }
}


function newestVersion(versions) {
  return versions.reduce((newest, version) => (newest && compareVersions(newest, version) >= 0 ? newest : version), null)
}

// 版本來源（Claude Code、Gemini CLI）一個版本常有上百條變更，以版本為單位通知。只有比該來源已知最新版本還新的版本
// 才算新發布；已知版本補抓到的條目（例如放寬保留上限後）安靜併入，避免升級後第一次同步就推送一大批。
export function notificationEntries(fresh, previousUpdates) {
  const knownVersionsBySource = new Map()
  for (const update of previousUpdates) {
    if (SOURCE_BY_ID.get(update.sourceId)?.kind !== 'github-releases' || !update.version) continue
    if (!knownVersionsBySource.has(update.sourceId)) knownVersionsBySource.set(update.sourceId, [])
    knownVersionsBySource.get(update.sourceId).push(update.version)
  }
  const releases = new Map()
  const days = new Map()
  const entries = []
  for (const update of fresh) {
    const definition = SOURCE_BY_ID.get(update.sourceId)
    // Claude Platform、Gemini API 同一天常一次公布好幾項，和面板一樣以日期合併成一則。
    if (definition?.splitBullets && update.publishedAt) {
      const key = `${update.sourceId}\n${update.publishedAt}`
      if (!days.has(key)) {
        const day = { kind: 'day', sourceId: update.sourceId, date: update.publishedAt, updates: [] }
        days.set(key, day)
        entries.push(day)
      }
      days.get(key).updates.push(update)
      continue
    }
    if (definition?.kind !== 'github-releases' || !update.version) { entries.push({ kind: 'update', update }); continue }
    const knownVersions = knownVersionsBySource.get(update.sourceId) ?? []
    const newestKnown = newestVersion(knownVersions)
    if (knownVersions.includes(update.version) || (newestKnown && compareVersions(update.version, newestKnown) <= 0)) continue
    const key = `${update.sourceId}\n${update.version}`
    if (!releases.has(key)) {
      const release = { kind: 'release', sourceId: update.sourceId, version: update.version, updates: [] }
      releases.set(key, release)
      entries.push(release)
    }
    releases.get(key).updates.push(update)
  }
  const flattened = entries.map(entry => (entry.kind === 'day' && entry.updates.length === 1 ? { kind: 'update', update: entry.updates[0] } : entry))
  // 某個版本來源沒有任何已知版本時（例如儲存遺失或剛加入），只通知它最新的一版。
  const newestBySource = new Map()
  for (const release of releases.values()) {
    if (knownVersionsBySource.has(release.sourceId)) continue
    newestBySource.set(release.sourceId, newestVersion([newestBySource.get(release.sourceId), release.version].filter(Boolean)))
  }
  return flattened.filter(entry => entry.kind !== 'release'
    || knownVersionsBySource.has(entry.sourceId)
    || entry.version === newestBySource.get(entry.sourceId))
}

const CHANGE_LABELS = Object.freeze({ added: '新增', improved: '改善', fixed: '修正', deprecated: '棄用', removed: '移除' })

function releaseCountsText(updates) {
  return Object.entries(CHANGE_LABELS)
    .map(([type, label]) => [label, updates.filter(update => update.changeType === type).length])
    .filter(([, count]) => count > 0)
    .map(([label, count]) => `${label} ${count}`)
    .join(' · ')
}

// 有發布時間（GitHub releases、X）時以本地日期顯示；publishedAt 是來源給的日期（releases 為 UTC）。
function displayDate(update) {
  if (update.publishedAtTime) {
    const local = localDateKey(update.publishedAtTime, Intl.DateTimeFormat().resolvedOptions().timeZone)
    if (local) return local
  }
  return update.publishedAt ?? '日期未提供'
}

function notificationBody(update) {
  return truncate(`${displayDate(update)} · ${CHANGE_LABELS[update.changeType] ?? '更新'} · ${update.title}`, 240)
}

function refreshRequestFrom({ force = false, sourceIds = null } = {}) {
  const ids = Array.isArray(sourceIds) ? sourceIds.filter(id => SOURCE_BY_ID.has(id)) : null
  return { forceAll: force === true && !ids, forceIds: new Set(force === true && ids ? ids : []), due: force !== true }
}

function mergeRefreshRequests(left, right) {
  if (!left) return right
  return {
    forceAll: left.forceAll || right.forceAll,
    forceIds: new Set([...left.forceIds, ...right.forceIds]),
    due: left.due || right.due,
  }
}

// 預算捨棄的 Claude Code 舊版本不必記：notificationEntries 不通知不比保留中最新版本新的版本，
// 省下的名額留給其他來源被捨棄的舊項目，否則它們重新讀到時會再通知一次。來源沒有保留任何版本時照常記。
export function knownIdsAfterFit(compared, kept, known) {
  const keptIds = kept.map(update => update.id)
  const keptSet = new Set(keptIds)
  const newestKept = new Map()
  for (const update of kept) {
    if (!SOURCE_BY_ID.get(update.sourceId)?.trimByRelease || !update.version) continue
    const current = newestKept.get(update.sourceId)
    if (!current || compareVersions(update.version, current) > 0) newestKept.set(update.sourceId, update.version)
  }
  const dropped = compared.filter(update => !keptSet.has(update.id))
  const coveredByVersion = new Set(dropped.filter((update) => {
    const newest = newestKept.get(update.sourceId)
    return newest && update.version && compareVersions(update.version, newest) <= 0
  }).map(update => update.id))
  const droppedOthers = dropped.filter(update => !coveredByVersion.has(update.id)).map(update => update.id)
  return [...new Set([...keptIds, ...droppedOthers, ...[...known].filter(id => !coveredByVersion.has(id))])].slice(0, MAX_KNOWN_IDS)
}

export function createUpdateRadarRuntime(api, options = {}) {
  const now = options.now ?? (() => Date.now())
  let state = emptyState()
  let drainPromise = null
  let queuedRequest = null
  let pendingSettings = null
  let settingsChanges = 0
  // 上次套用設定後，任何一次設定變更曾關掉的 AI（之後又打開也算），套用設定時才清空。設定只在兩次同步之間套用，
  // 只看最後的設定值會漏掉「關掉又打開」（同步中、或前一筆設定還在寫入時都可能發生）：這些 AI 在進行中的同步裡
  // 一律不抓、不通知，套用時已重新打開的當成重新打開處理。這份記錄也寫進 TURNED_OFF_KEY，重啟後讀回。
  const turnedOffSinceApply = new Set()
  // 已套用、但套用結果（移出基準、清掉下次讀取時間）還沒成功寫進主存檔的 AI。主存檔寫入失敗時
  // （例如超過宿主的儲存上限）記錄不能清掉，否則重啟後既沒有套用結果也沒有記錄，新版會被當成一般更新通知。
  const appliedNotPersisted = new Set()
  // 啟動時讀不到設定：不知道宿主目前的開關，記錄裡的 AI 先維持跳過，每次同步前再讀一次設定。
  let settingsKnown = false
  let turnedOffWrite = Promise.resolve()

  function saveTurnedOff() {
    const value = [...new Set([...turnedOffSinceApply, ...appliedNotPersisted])]
    turnedOffWrite = turnedOffWrite.then(async () => {
      try { await api.storage.set(TURNED_OFF_KEY, value) } catch (error) {
        await api.log.warn('Update Radar storage write failed', errorCode(error))
      }
    })
    return turnedOffWrite
  }

  async function postState() {
    try { await api.ui.postMessage({ type: 'radar:state', state: panelStateFor(state) }) } catch {}
  }

  async function persist() {
    const persistedApplied = [...appliedNotPersisted]
    try {
      await api.storage.set(STATE_KEY, storedStateFor(state))
    } catch (error) {
      await api.log.warn('Update Radar storage write failed', errorCode(error))
      return false
    }
    if (persistedApplied.length) {
      for (const id of persistedApplied) appliedNotPersisted.delete(id)
      await saveTurnedOff()
    }
    return true
  }

  async function notify(item) {
    try {
      await api.feed.notify(item)
    } catch (error) {
      await api.log.warn('Update Radar notification failed', errorCode(error))
    }
  }

  function entrySourceId(entry) {
    return entry.sourceId ?? (entry.updates ?? [entry.update])[0]?.sourceId
  }

  async function notifyNewUpdates(allEntries) {
    // 逐則送出時每則都要再看一次：前一則還在送的時候也可能關掉 AI。
    const allowed = entry => !turnedOffDuringSync(SOURCE_BY_ID.get(entrySourceId(entry)))
    const entries = allEntries.filter(allowed)
    // App 的 PluginFeedController 只接受 normal／low，其他值會回 invalid_request，通知中心就收不到。
    if (entries.length > 3) {
      const updates = entries.flatMap(entry => entry.updates ?? [entry.update])
      const key = entries.map(entry => (entry.kind === 'release' ? `${entry.sourceId}-${entry.version}` : (entry.updates ?? [entry.update])[0].id)).join('-')
      await notify({
        title: `AI 更新雷達有 ${entries.length} 則新內容`,
        body: '打開更新雷達查看詳情。',
        link: updates[0].sourceUrl,
        priority: 'normal',
        dedupeKey: `update-radar-batch-${key.slice(0, 95)}`,
      })
      return
    }
    for (const entry of [...entries].reverse()) {
      if (!allowed(entry)) continue
      if (entry.kind === 'release') {
        const first = entry.updates[0]
        await notify({
          title: `${SOURCE_BY_ID.get(entry.sourceId)?.label ?? 'AI'} ${entry.version} 已發布`,
          body: truncate(`${displayDate(first)} · ${releaseCountsText(entry.updates)}`, 240),
          link: first.sourceUrl,
          priority: 'normal',
          dedupeKey: truncate(`update-radar-${entry.sourceId}-${entry.version}`, 128),
        })
        continue
      }
      if (entry.kind === 'day') {
        const first = entry.updates[0]
        await notify({
          title: `${SOURCE_BY_ID.get(entry.sourceId)?.label ?? 'AI'} 有 ${entry.updates.length} 項更新`,
          body: truncate(`${entry.date} · ${releaseCountsText(entry.updates)} · ${first.title}`, 240),
          link: first.sourceUrl,
          priority: 'normal',
          dedupeKey: `update-radar-${first.id}-day`,
        })
        continue
      }
      const { update } = entry
      const definition = SOURCE_BY_ID.get(update.sourceId)
      const isXPost = definition?.kind === 'x-public-profile'
      const title = isXPost
        ? `${definition.label} 發了新${update.postKind === 'self-reply' ? '續文' : '貼文'}`
        : `${definition?.label ?? 'AI'} 有新更新`
      await notify({
        title,
        body: isXPost ? truncate(update.summary || update.title, 240) : notificationBody(update),
        link: update.sourceUrl,
        priority: 'normal',
        dedupeKey: `update-radar-${update.id}`,
      })
    }
  }

  async function readStoredState() {
    try {
      const stored = await api.storage.get(STATE_KEY)
      const normalized = stored.found ? normalizeStoredState(stored.value, now) : null
      if (normalized) state = normalized
    } catch (error) {
      await api.log.warn('Update Radar storage read failed', errorCode(error))
    }
    try {
      const turnedOff = await api.storage.get(TURNED_OFF_KEY)
      if (turnedOff.found && Array.isArray(turnedOff.value)) {
        for (const id of turnedOff.value) if (AI_GROUP_IDS.has(id)) turnedOffSinceApply.add(id)
      }
    } catch (error) {
      await api.log.warn('Update Radar storage read failed', errorCode(error))
    }
  }

  function dueDefinitions(request) {
    const current = now()
    return SOURCE_DEFINITIONS.filter((definition) => {
      if (!isSourceEnabled(state, definition)) return false
      if (request.forceAll || request.forceIds.has(definition.id)) return true
      if (!request.due) return false
      const source = state.sources.find(item => item.id === definition.id)
      return !source?.nextAttemptAt || Date.parse(source.nextAttemptAt) <= current
    })
  }

  async function notifyCodexReset(reset) {
    const formattedAt = new Intl.DateTimeFormat('zh-TW', {
      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    }).format(new Date(reset.announcedAt))
    try {
      await api.feed.notify({
        title: 'Codex 用量已重設',
        body: `${resetTypeLabel(reset.resetType)} · ${formattedAt}`,
        ...(reset.sourceUrl ? { link: reset.sourceUrl } : {}),
        priority: 'normal',
        dedupeKey: `codex-reset-${reset.id}`,
      })
    } catch (error) {
      await api.log.warn('Update Radar Codex reset notification failed', errorCode(error))
    }
  }

  async function performRefresh(request) {
    const definitions = dueDefinitions(request)
    if (definitions.length === 0) {
      return state
    }
    const selectedIds = new Set(definitions.map(definition => definition.id))
    const sourcesBeforeSync = state.sources
    state = {
      ...state,
      sources: state.sources.map((source) => {
        if (!selectedIds.has(source.id)) return source
        const loadingSource = { ...source, status: 'loading' }
        delete loadingSource.error
        return loadingSource
      }),
      lastCheckedAt: isoNow(now),
    }
    await postState()

    const baseline = new Set(state.baselineSourceIds)
    const known = new Set(state.knownIds)
    const fresh = []
    let updates = state.updates.filter(update => !selectedIds.has(update.sourceId))
    const nextSources = [...state.sources]
    let codexReset = state.codexReset
    let lastNotifiedCodexReset = state.lastNotifiedCodexReset
    let resetToNotify = null
    let anySuccess = false

    for (const definition of definitions) {
      const sourceIndex = nextSources.findIndex(source => source.id === definition.id)
      const retained = definition.id === 'codex-resets' ? [] : cachedSourceUpdates(state, definition, now)
      // 同步途中關掉的 AI：不再抓取，讀到一半的結果也捨棄，資料與來源狀態維持同步前的樣子；設定在這次同步結束後才套用。
      const skipTurnedOff = () => {
        updates.push(...retained)
        const before = sourcesBeforeSync.find(source => source.id === definition.id)
        if (before && sourceIndex !== -1) nextSources[sourceIndex] = before
      }
      if (turnedOffDuringSync(definition)) {
        skipTurnedOff()
        continue
      }
      const previous = nextSources[sourceIndex] ?? emptySource(definition)
      const checkedAt = isoNow(now)
      const hasCachedData = definition.id === 'codex-resets' ? Boolean(codexReset) : retained.length > 0
      try {
        const response = await fetchSource(api, definition, now, previous.validators, hasCachedData, () => turnedOffDuringSync(definition))
        if (turnedOffDuringSync(definition)) {
          skipTurnedOff()
          continue
        }
        if (response.notModified) {
          if (!hasCachedData) throw Object.assign(new Error('source_cache_missing'), { code: 'source_cache_missing' })
          const itemCount = definition.id === 'codex-resets' ? 1 : retained.length
          if (definition.id !== 'codex-resets') updates.push(...retained)
          // 304 代表內容與上次相同，上次的內容就是基準；不加回的話，重新打開 AI 後的第一個新版會被當成首次讀取而不通知。
          baseline.add(definition.id)
          nextSources[sourceIndex] = {
            ...emptySource(definition), status: 'ok', itemCount, fetchedAt: checkedAt,
            nextAttemptAt: new Date(Date.parse(checkedAt) + definition.intervalSec * 1000).toISOString(),
            ...(previous.validators ? { validators: previous.validators } : {}),
          }
          anySuccess = true
          continue
        }
        const collected = response.value
        if (definition.id === 'codex-resets') {
          if (baseline.has(definition.id) && shouldNotifyCodexReset(codexReset, collected, lastNotifiedCodexReset)) {
            resetToNotify = collected.latestReset
            lastNotifiedCodexReset = { id: collected.latestReset.id, announcedAt: collected.latestReset.announcedAt }
          }
          codexReset = collected
          baseline.add(definition.id)
          nextSources[sourceIndex] = {
            ...emptySource(definition), status: 'ok', itemCount: 1, fetchedAt: checkedAt,
            nextAttemptAt: new Date(Date.parse(checkedAt) + definition.intervalSec * 1000).toISOString(),
            ...(response.validators ? { validators: response.validators } : {}),
          }
          anySuccess = true
          continue
        }
        updates.push(...collected)
        if (baseline.has(definition.id)) fresh.push(...collected.filter(update => !known.has(update.id)))
        for (const update of collected) known.add(update.id)
        baseline.add(definition.id)
        nextSources[sourceIndex] = {
          ...emptySource(definition), status: 'ok', itemCount: collected.length, fetchedAt: checkedAt,
          nextAttemptAt: new Date(Date.parse(checkedAt) + definition.intervalSec * 1000).toISOString(),
          ...(response.validators ? { validators: response.validators } : {}),
        }
        anySuccess = true
      } catch (error) {
        if (turnedOffDuringSync(definition)) {
          skipTurnedOff()
          continue
        }
        updates.push(...retained)
        const failures = Math.min(20, previous.failures + 1)
        const retryAfterSeconds = error?.code === 'source_rate_limited'
          ? retryAfterDelaySeconds(error.retryAfter, now())
          : null
        const retrySeconds = retryAfterSeconds
          ?? (errorCode(error) === 'x_login_required' ? X_LOGIN_REQUIRED_RETRY_SECONDS : null)
          ?? RETRY_DELAYS_SECONDS[Math.min(failures - 1, RETRY_DELAYS_SECONDS.length - 1)]
        const retryBase = retryAfterSeconds === null ? Date.parse(checkedAt) : now()
        const validators = errorCode(error) === 'source_cache_missing' ? null : previous.validators
        nextSources[sourceIndex] = {
          ...emptySource(definition), status: retained.length || (definition.id === 'codex-resets' && codexReset) ? 'stale' : 'error',
          itemCount: definition.id === 'codex-resets' ? (codexReset ? 1 : 0) : retained.length,
          failures, error: errorCode(error),
          ...(previous.fetchedAt ? { fetchedAt: previous.fetchedAt } : {}),
          nextAttemptAt: new Date(retryBase + retrySeconds * 1000).toISOString(),
          ...(validators ? { validators } : {}),
        }
        await api.log.warn(`Update Radar source failed: ${definition.id}`, errorCode(error))
      }
    }

    const completedAt = isoNow(now)
    const merged = [...new Map(sortUpdates(updates).map(update => [update.id, update])).values()]
    // 各來源已限制在自己的 maxItems 內，總數不會超過 MAX_UPDATES，不必再截。
    const compared = withVersionComparisons(merged)
    const previousUpdates = state.updates
    state = fitStateToMessageBudget({
      schemaVersion: STATE_SCHEMA_VERSION,
      parserVersion: PARSER_VERSION,
      disabledAi: state.disabledAi,
      aiSettingsAllOff: state.aiSettingsAllOff,
      sources: nextSources.map(source => ({
        ...source,
        itemCount: source.id === 'codex-resets' ? (codexReset ? 1 : 0) : compared.filter(update => update.sourceId === source.id).length,
      })),
      updates: compared,
      codexReset,
      lastNotifiedCodexReset,
      knownIds: [],
      baselineSourceIds: [...baseline],
      lastCheckedAt: completedAt,
      lastSuccessAt: anySuccess ? completedAt : state.lastSuccessAt,
    })
    state = { ...state, knownIds: knownIdsAfterFit(compared, state.updates, known) }
    await persist()
    await postState()
    // 抓取期間或通知送出期間才關掉的 AI 也不通知；notifyNewUpdates 每則送出前都會再看一次。
    await notifyNewUpdates(notificationEntries(fresh, previousUpdates))
    if (resetToNotify && !turnedOffDuringSync(SOURCE_BY_ID.get('codex-resets'))) await notifyCodexReset(resetToNotify)
    return state
  }

  function turnedOffDuringSync(definition) {
    return Boolean(definition && turnedOffSinceApply.has(definition.ai))
  }

  async function readSettings() {
    try {
      return await api.settings.get()
    } catch (error) {
      await api.log.warn('Update Radar settings read failed', errorCode(error))
      return null
    }
  }

  // 關掉的 AI 不再抓取，資料留著。重新打開時把它的來源移出基準，第一次讀到的內容只當成新基準、不補發通知。
  // 回傳重新打開的來源，由呼叫端決定何時抓取。
  function applyAiSettings(settings) {
    const next = aiSettingsFrom(settings)
    // 關掉後又打開的 AI 也算重新打開：進行中的同步沒抓它（或捨棄了讀到的結果），要立即補抓、只當基準。
    const reenabled = [...new Set([...state.disabledAi, ...turnedOffSinceApply])].filter(id => !next.disabledAi.includes(id))
    // 記錄要等套用結果寫進主存檔後才清（見 persist）。這次才關掉的 AI 也記下：啟動時或重讀設定才得知關掉的，
    // 沒經過 onSettingsChange；主存檔寫不進去時，重啟後只剩這份記錄能說明它關過。
    const before = appliedNotPersisted.size
    for (const id of turnedOffSinceApply) appliedNotPersisted.add(id)
    for (const id of next.disabledAi) if (!state.disabledAi.includes(id)) appliedNotPersisted.add(id)
    const recordChanged = turnedOffSinceApply.size > 0 || appliedNotPersisted.size !== before
    turnedOffSinceApply.clear()
    if (recordChanged) void saveTurnedOff()
    settingsKnown = true
    const sourceIds = SOURCE_DEFINITIONS.filter(definition => reenabled.includes(definition.ai)).map(definition => definition.id)
    const changed = sourceIds.length > 0
      || next.aiSettingsAllOff !== state.aiSettingsAllOff
      || next.disabledAi.length !== state.disabledAi.length
      || next.disabledAi.some(id => !state.disabledAi.includes(id))
    state = {
      ...state,
      ...next,
      baselineSourceIds: state.baselineSourceIds.filter(id => !sourceIds.includes(id)),
      // 重新打開的來源清掉下次讀取時間並存檔：立即補抓在途中被中斷（例如停用外掛）時，重啟後仍會立即抓取。
      sources: state.sources.map(source => (sourceIds.includes(source.id) ? { ...source, nextAttemptAt: null } : source)),
    }
    return { changed, sourceIds }
  }

  // 設定變更不等整個佇列跑完：排進 pendingSettings，由 drainRefreshes 在兩次同步之間套用。
  // 同步進行中不能套用：它結束時會用開始時的基準覆寫 baselineSourceIds，把剛移出的來源加回去。
  function onSettingsChange(settings) {
    settingsChanges += 1
    settingsKnown = true
    pendingSettings = settings
    const before = turnedOffSinceApply.size
    for (const id of aiSettingsFrom(settings).disabledAi) if (!state.disabledAi.includes(id)) turnedOffSinceApply.add(id)
    if (turnedOffSinceApply.size !== before) void saveTurnedOff()
    return startDrain()
  }

  // 套用設定；重新打開的 AI 排進佇列立即抓取，第一次讀到的內容只當基準。
  async function applyPendingSettings() {
    const settings = pendingSettings
    pendingSettings = null
    const { changed, sourceIds } = applyAiSettings(settings)
    if (!changed) return
    if (sourceIds.length) queuedRequest = mergeRefreshRequests(queuedRequest, refreshRequestFrom({ force: true, sourceIds }))
    await persist()
    await postState()
  }

  // 同步進行中收到的要求（手動重新整理、單一來源重試、重新打開的 AI、排程）合併排隊，目前這次結束後接著跑，
  // 回傳的 promise 在自己的要求跑完後才完成；不會拿到別人那次只抓部分來源的同步。
  function refresh(options = {}) {
    queuedRequest = mergeRefreshRequests(queuedRequest, refreshRequestFrom(options))
    return startDrain()
  }

  function startDrain() {
    if (!drainPromise) drainPromise = drainRefreshes()
    return drainPromise
  }

  async function drainRefreshes() {
    // 先讓出一次，drainPromise 才會在這裡清空之前就已經指派好。
    await Promise.resolve()
    try {
      while (pendingSettings || queuedRequest) {
        if (pendingSettings) {
          await applyPendingSettings()
          continue
        }
        // 啟動時讀不到設定：每次同步前再讀一次，讀到了先套用再同步。
        if (!settingsKnown) {
          const changesBeforeRead = settingsChanges
          const settings = await readSettings()
          if (settings && settingsChanges === changesBeforeRead) {
            pendingSettings = settings
            continue
          }
        }
        const request = queuedRequest
        queuedRequest = null
        try {
          await performRefresh(request)
        } catch (error) {
          try { await api.log.warn('Update Radar refresh failed', errorCode(error)) } catch {}
        }
      }
    } finally {
      // 和最後一次檢查佇列在同一步清空：之後的 refresh() 會開新的一輪，不會拿到已結束的 promise 而被漏掉。
      drainPromise = null
    }
    return state
  }

  async function start() {
    await readStoredState()
    // 先訂閱再讀，讀取期間的變更才不會漏接；讀取期間已收到變更時，以變更為準。
    try {
      api.settings.onChange((settings) => { void onSettingsChange(settings) })
    } catch (error) {
      await api.log.warn('Update Radar settings subscription failed', errorCode(error))
    }
    const changesBeforeRead = settingsChanges
    const settings = await readSettings()
    // 讀不到設定時沿用存檔裡的選擇（沒有存檔就全部顯示），不把使用者關掉的 AI 打開。
    // 讀取期間已收到變更時，那次變更已排進佇列，以它為準。外掛關閉期間重新打開的 AI 會跟著第一次同步立即抓取。
    if (settings && settingsChanges === changesBeforeRead) {
      pendingSettings = settings
      await applyPendingSettings()
    }
    await postState()
    api.ui.onMessage(async (message) => {
      if (!message || typeof message !== 'object') return
      if (message.type === 'radar:get-state') await postState()
      if (message.type === 'radar:refresh') await refresh({ force: true })
      if (message.type === 'radar:retry-source' && SOURCE_BY_ID.has(message.sourceId)) {
        await refresh({ force: true, sourceIds: [message.sourceId] })
      }
    })
    await refresh()
    api.schedule.every(HEARTBEAT_SECONDS, () => { void refresh() })
  }

  return { refresh, start, getState: () => state }
}

export function parseOpenAiChangelog(markdown) {
  return parseSource(SOURCE_BY_ID.get('openai-api'), markdown)
}

export default {
  async activate(api) {
    const runtime = createUpdateRadarRuntime(api)
    await runtime.start()
  },
}
