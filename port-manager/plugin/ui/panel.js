import {
  GROUP_BY,
  MAX_IGNORES,
  MAX_PINS,
  PREFS_KEY,
  PREFS_MAX_BYTES,
  TEXT,
  VIEW_FILTERS,
  addRule,
  createPrefsWriter,
  createRefreshController,
  defaultPrefs,
  describeError,
  describeResult,
  entryRuleKeys,
  entrySignature,
  errorCodeOf,
  formatAgo,
  isLanReachable,
  isOpenable,
  isTerminable,
  organize,
  pickLocale,
  removeRules,
  resolveLocale,
  ruleKey,
  ruleLabel,
  rulesFor,
  sanitizePrefs,
  sanitizeSettings,
  serializePrefs,
} from '../dist/core.js'

const api = window.agentPetsPlugin
const groupsRoot = document.querySelector('#groups')
const status = document.querySelector('#status')
const notice = document.querySelector('#notice')
const summary = document.querySelector('#summary')
const updated = document.querySelector('#updated')
const refreshButton = document.querySelector('#refresh')
const searchInput = document.querySelector('#search')
const groupSelect = document.querySelector('#group-by')
const ignoredSummary = document.querySelector('#ignored-summary')
const ignoredList = document.querySelector('#ignored-list')

const snoozeLine = document.querySelector('#snooze')

let settingsError = null
const locale = await (async () => {
  try {
    return resolveLocale(sanitizeSettings(await api.settings.get()).settings.language, navigator.language)
  } catch (error) {
    settingsError = errorCodeOf(error)
    return pickLocale(navigator.language)
  }
})()
const text = TEXT[locale]
const copy = text.organize
document.documentElement.lang = locale

const SEARCH_DEBOUNCE_MS = 150
const rows = new Map()
const sections = new Map()
const entries = new Map()
const busyActions = new Set()
let snapshot = null
let lastSnapshotAt = null
let query = ''
let prefs = defaultPrefs()
let writeBlockedMessage = null
let ignoredRenderKey = null

const element = (tag, className, content) => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (content !== undefined) node.textContent = content
  return node
}

function show(target, message, tone = 'info') {
  target.textContent = message
  target.hidden = message === ''
  target.dataset.tone = tone
}

function button(label, dataset, className = '') {
  const node = element('button', `action ${className}`.trim(), label)
  node.type = 'button'
  Object.assign(node.dataset, dataset)
  return node
}

function startedText(entry) {
  return entry.startedAt === null ? '' : `${text.started} ${formatAgo(entry.startedAt, Date.now(), locale)}`
}

function moreMenu(key, entry) {
  const menu = element('details', 'more')
  const toggle = element('summary', 'more-toggle', copy.more)
  toggle.dataset.key = key
  toggle.dataset.action = 'more'
  const options = element('div', 'more-options')
  for (const rule of rulesFor(entry)) options.append(button(copy.pin[rule.kind], { key, action: 'pin', kind: rule.kind }, 'secondary'))
  for (const rule of rulesFor(entry)) options.append(button(copy.ignore[rule.kind], { key, action: 'ignore', kind: rule.kind }, 'secondary'))
  menu.append(toggle, options)
  return menu
}

function buildEntryRow(item) {
  const { key, entry, pinned } = item
  const row = element('li', 'port-row')
  row.dataset.key = key
  row.dataset.port = String(entry.port)
  const head = element('div', 'head')
  head.append(element('strong', 'port', `:${entry.port}`), element('span', 'name', entry.processName ?? text.unknownProcess))
  if (entry.pid !== null) head.append(element('span', 'pid', `pid ${entry.pid}`))
  row.append(head)

  const meta = element('div', 'meta')
  meta.append(element('span', 'bind', text.bind[entry.bind]))
  if (entry.via) meta.append(element('span', 'via', text.via[entry.via]))
  const started = element('span', 'started', startedText(entry))
  started.hidden = entry.startedAt === null
  meta.append(started)
  row.append(meta)

  if (isLanReachable(entry)) row.append(element('div', 'warning', text.lan))
  if (entry.knownService) row.append(element('div', 'note', text.services[entry.knownService] ?? entry.knownService))

  const actions = element('div', 'actions')
  if (isOpenable(entry)) actions.append(button(text.open, { key, action: 'open' }, 'open'))
  if (isTerminable(entry)) actions.append(button(text.end, { key, action: 'end' }, 'end secondary'))
  if (pinned) actions.append(button(copy.unpin, { key, action: 'unpin' }, 'secondary'))
  else actions.append(moreMenu(key, entry))
  row.append(actions)
  return { node: row, started }
}

function buildAbsentRow(item) {
  const row = element('li', 'port-row absent')
  row.dataset.key = item.key
  const head = element('div', 'head')
  if (item.rule.port !== undefined) head.append(element('strong', 'port', `:${item.rule.port}`))
  head.append(element('span', 'name', item.rule.kind === 'port' ? '' : item.rule.name))
  head.append(element('span', 'state', copy.notRunning))
  row.append(head)
  const actions = element('div', 'actions')
  actions.append(button(copy.unpin, { key: item.key, action: 'unpin-rule', rule: ruleKey(item.rule) }, 'secondary'))
  row.append(actions)
  return { node: row, started: null }
}

function signatureOf(item) {
  return item.type === 'entry' ? `${entrySignature(item.entry)}\u0000${item.pinned}` : item.key
}

function focusedControl() {
  const active = document.activeElement
  if (!(active instanceof HTMLElement) || !groupsRoot.contains(active) || !active.dataset.key) return null
  return { key: active.dataset.key, action: active.dataset.action, kind: active.dataset.kind }
}

function restoreFocus(focus) {
  if (!focus) return
  const kind = focus.kind ? `[data-kind="${CSS.escape(focus.kind)}"]` : ''
  groupsRoot.querySelector(`[data-key="${CSS.escape(focus.key)}"][data-action="${CSS.escape(focus.action)}"]${kind}`)?.focus()
}

function sectionFor(group) {
  let section = sections.get(group.id)
  if (!section) {
    const node = element('section', 'group')
    node.dataset.group = group.id
    const heading = element('h2', 'group-title')
    const list = element('ul', 'rows')
    node.append(heading, list)
    section = { node, heading, list }
  }
  section.heading.textContent = group.title ?? ''
  section.heading.hidden = group.title === null
  return section
}

function renderView() {
  if (!snapshot) return
  const view = organize(snapshot.entries, prefs, query, locale)
  entries.clear()
  const nextRows = new Map()
  const nextSections = new Map()
  let changed = groupsRoot.children.length !== view.groups.length

  for (const [index, group] of view.groups.entries()) {
    const section = sectionFor(group)
    nextSections.set(group.id, section)
    if (groupsRoot.children[index] !== section.node) changed = true
    const nodes = []
    for (const item of group.items) {
      if (item.type === 'entry') entries.set(item.key, item.entry)
      const signature = signatureOf(item)
      const existing = rows.get(item.key)
      let row
      if (existing && existing.signature === signature) {
        row = existing
        if (row.started) row.started.textContent = startedText(item.entry)
      } else {
        row = { ...(item.type === 'entry' ? buildEntryRow(item) : buildAbsentRow(item)), signature }
      }
      nextRows.set(item.key, row)
      nodes.push(row.node)
    }
    const sameRows = nodes.length === section.list.children.length && nodes.every((node, at) => section.list.children[at] === node)
    if (!sameRows) {
      const focus = focusedControl()
      section.list.replaceChildren(...nodes)
      restoreFocus(focus)
    }
  }

  if (changed) {
    const focus = focusedControl()
    const scroller = document.scrollingElement
    const scrollTop = scroller?.scrollTop ?? 0
    groupsRoot.replaceChildren(...view.groups.map(group => nextSections.get(group.id).node))
    if (scroller) scroller.scrollTop = scrollTop
    restoreFocus(focus)
  }
  rows.clear()
  for (const [key, value] of nextRows) rows.set(key, value)
  sections.clear()
  for (const [key, value] of nextSections) sections.set(key, value)

  const parts = [copy.shown(view.shown, view.total)]
  if (view.ignored > 0) parts.push(copy.hiddenByIgnore(view.ignored))
  summary.textContent = view.total > 0 && view.groups.length === 0 ? `${copy.noMatch} ${parts.join(' · ')}` : parts.join(' · ')
}

function renderIgnored() {
  const key = prefs.ignores.map(ruleKey).join('\n')
  ignoredSummary.textContent = copy.ignoredRules(prefs.ignores.length)
  if (key === ignoredRenderKey) return
  ignoredRenderKey = key
  const focusRule = document.activeElement instanceof HTMLElement && ignoredList.contains(document.activeElement)
  const items = prefs.ignores.map(rule => {
    const item = element('li', 'ignored-rule')
    item.append(element('span', 'rule-label', ruleLabel(rule, locale)), button(copy.unignore, { action: 'unignore', rule: ruleKey(rule) }, 'secondary'))
    return item
  })
  ignoredList.replaceChildren(...(items.length > 0 ? items : [element('li', 'ignored-empty', copy.noIgnoredRules)]))
  if (focusRule) (ignoredList.querySelector('button') ?? ignoredSummary).focus()
}

function syncToolbar() {
  for (const input of document.querySelectorAll('[data-filter]')) input.checked = prefs.view[input.dataset.filter] === true
  groupSelect.value = prefs.view.groupBy
}

const writer = createPrefsWriter({
  write: async next => {
    const { value, bytes } = serializePrefs(next)
    if (bytes > PREFS_MAX_BYTES) throw Object.assign(new Error('too_large'), { code: 'too_large' })
    await api.storage.set(PREFS_KEY, value)
  },
  onError: (code, saved) => {
    prefs = saved ?? defaultPrefs()
    show(notice, describeError('storageSet', code, locale), 'error')
    renderAll()
  },
})

function renderAll() {
  syncToolbar()
  renderView()
  renderIgnored()
}

function applyPrefs(next) {
  prefs = next
  renderAll()
  if (writeBlockedMessage !== null) {
    show(notice, writeBlockedMessage, 'warning')
    return
  }
  void writer.save(next)
}

async function loadPrefs() {
  try {
    const stored = await api.storage.get(PREFS_KEY)
    const result = sanitizePrefs(stored.found ? stored.value : undefined)
    prefs = result.prefs
    if (result.readOnly) writeBlockedMessage = copy.readOnly
    if (result.readOnly) show(notice, copy.readOnly, 'warning')
    else if (result.dropped > 0) show(notice, copy.repaired, 'warning')
  } catch (error) {
    // 讀不到就不寫，避免用預設值覆蓋原本存下來的資料。
    writeBlockedMessage = describeError('storageGet', errorCodeOf(error), locale)
    show(notice, writeBlockedMessage, 'error')
  }
  writer.baseline(prefs)
  renderAll()
}

function updateAgo() {
  if (lastSnapshotAt === null) {
    updated.textContent = text.neverUpdated
    return
  }
  const time = element('time', '', formatAgo(lastSnapshotAt, Date.now(), locale))
  time.dateTime = new Date(lastSnapshotAt).toISOString()
  updated.replaceChildren(`${text.updatedAgo} `, time)
}

function onSnapshot(next) {
  snapshot = next
  lastSnapshotAt = Date.now()
  updateAgo()
  renderView()
  const notes = []
  if (next.entries.length === 0) notes.push(text.empty)
  if (next.truncated) notes.push(text.truncated)
  if (next.platformSupport === 'experimental') notes.push(text.experimental)
  show(status, notes.join(' '))
}

const controller = createRefreshController({
  list: () => api.ports.list(),
  now: () => Date.now(),
  setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimer: timer => clearTimeout(timer),
  isHidden: () => document.hidden,
  onSnapshot,
  onError: (code, retryInMs) => {
    const message = describeError('list', code, locale)
    const suffix = retryInMs === null ? text.paused : text.retryIn(Math.round(retryInMs / 1000))
    show(status, `${message} ${suffix}`, code === 'rate_limited' ? 'info' : 'error')
  },
  onBusy: busy => {
    refreshButton.textContent = busy ? text.refreshing : text.refresh
    refreshButton.setAttribute('aria-busy', String(busy))
  },
})

async function runAction(key, operation, task) {
  const id = entries.get(key)?.id
  if (!id || busyActions.has(key)) return
  busyActions.add(key)
  try {
    await task(id)
  } catch (error) {
    const code = errorCodeOf(error)
    show(notice, describeError(operation, code, locale), 'error')
    if (code === 'entry_stale' || code === 'invalid_request') void controller.refresh({ manual: true })
  } finally {
    busyActions.delete(key)
  }
}

function addFromEntry(list, key, kind) {
  const entry = entries.get(key)
  if (!entry) return
  const [rule] = rulesFor(entry, [kind])
  if (!rule) return
  const result = addRule(prefs, list, rule)
  if (result.full) {
    show(notice, list === 'pins' ? copy.pinLimit(MAX_PINS) : copy.ignoreLimit(MAX_IGNORES), 'warning')
    return
  }
  if (!result.added) return
  show(notice, '')
  applyPrefs(result.prefs)
  if (list === 'ignores') ignoredSummary.focus()
}

const ACTIONS = {
  open: key => runAction(key, 'openInBrowser', async id => {
    await api.ports.openInBrowser(id)
    show(notice, text.opened)
  }),
  end: key => runAction(key, 'terminate', async id => {
    const { result } = await api.ports.terminate(id)
    show(notice, describeResult(result, locale), result === 'still_listening' ? 'warning' : 'info')
    void controller.refresh({ manual: true })
  }),
  pin: (key, target) => addFromEntry('pins', key, target.dataset.kind),
  ignore: (key, target) => addFromEntry('ignores', key, target.dataset.kind),
  unpin: key => {
    const entry = entries.get(key)
    if (entry) applyPrefs(removeRules(prefs, 'pins', entryRuleKeys(entry)))
  },
  'unpin-rule': (_key, target) => applyPrefs(removeRules(prefs, 'pins', [target.dataset.rule])),
}

groupsRoot.addEventListener('click', event => {
  const target = event.target instanceof Element ? event.target.closest('button[data-action]') : null
  const action = target && ACTIONS[target.dataset.action]
  if (action) void action(target.dataset.key, target)
})

ignoredList.addEventListener('click', event => {
  const target = event.target instanceof Element ? event.target.closest('button[data-action="unignore"]') : null
  if (target) applyPrefs(removeRules(prefs, 'ignores', [target.dataset.rule]))
})

let searchTimer = null
const applySearch = () => {
  clearTimeout(searchTimer)
  searchTimer = null
  query = searchInput.value
  renderView()
}
searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(applySearch, SEARCH_DEBOUNCE_MS)
})
searchInput.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || searchInput.value === '') return
  event.preventDefault()
  searchInput.value = ''
  applySearch()
})

for (const input of document.querySelectorAll('[data-filter]')) {
  input.addEventListener('change', () => applyPrefs({ ...prefs, view: { ...prefs.view, [input.dataset.filter]: input.checked } }))
}
groupSelect.addEventListener('change', () => {
  if (GROUP_BY.includes(groupSelect.value)) applyPrefs({ ...prefs, view: { ...prefs.view, groupBy: groupSelect.value } })
})

document.querySelector('#title').textContent = text.title
document.title = text.title
document.querySelector('#search-label').textContent = copy.search
searchInput.placeholder = copy.searchPlaceholder
document.querySelector('#filters-label').textContent = copy.filters
for (const filter of VIEW_FILTERS) document.querySelector(`[data-filter-label="${filter}"]`).textContent = copy[filter]
document.querySelector('#group-label').textContent = copy.groupBy
groupSelect.replaceChildren(...GROUP_BY.map(value => {
  const option = element('option', '', copy.groups[value])
  option.value = value
  return option
}))
refreshButton.textContent = text.refresh
refreshButton.addEventListener('click', () => {
  show(notice, '')
  void controller.refresh({ manual: true })
})
document.addEventListener('visibilitychange', () => controller.visibilityChanged())
setInterval(updateAgo, 1000)

const applyMode = theme => { document.documentElement.style.colorScheme = theme.mode }
api.theme.onDidChange(applyMode)
api.theme.get().then(applyMode).catch(() => {})

const timeFormat = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' })
api.ui.onMessage(message => {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.type !== 'status') return
  const until = message.snoozedUntil
  if (until === null) show(snoozeLine, '')
  else if (Number.isSafeInteger(until) && until > Date.now()) show(snoozeLine, text.snoozedUntil(timeFormat.format(until)), 'warning')
})
api.ui.postMessage({ type: 'hello' }).catch(() => {})

updateAgo()
if (settingsError !== null) show(notice, describeError('settingsGet', settingsError, locale), 'warning')
await loadPrefs()
await controller.refresh()
