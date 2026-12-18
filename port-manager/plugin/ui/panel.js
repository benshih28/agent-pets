import {
  GROUP_BY,
  GROUP_ROW_LIMIT,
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
  isGroupCollapsed,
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
  toggleCollapsed,
} from '../dist/core.js'

const api = window.agentPetsPlugin
const groupsRoot = document.querySelector('#groups')
const status = document.querySelector('#status')
const notice = document.querySelector('#notice')
const summary = document.querySelector('#summary')
const updated = document.querySelector('#updated')
const refreshButton = document.querySelector('#refresh')
const searchInput = document.querySelector('#search')
const groupRadios = document.querySelector('#group-by')
const filtersToggle = document.querySelector('#filters-toggle')
const filtersToggleLabel = document.querySelector('#filters-toggle-label')
const filtersPanel = document.querySelector('#filters-panel')
const refreshLabel = document.querySelector('#refresh-label')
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
let idSequence = 0
const openDetails = new Set()
const expandedGroups = new Set()
const sessionCollapsed = new Set()

const ICONS = {
  refresh: ['M13.5 8a5.5 5.5 0 1 1-1.6-3.9', 'M13.5 2.5v3h-3'],
  filter: ['M2.5 4.5h11', 'M4.5 8h7', 'M6.5 11.5h3'],
  search: ['M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10z', 'M10.6 10.6l3 3'],
  chevron: ['M4 6l4 4 4-4'],
  external: ['M9 2.5h4.5V7', 'M13.5 2.5l-6 6', 'M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3'],
  stop: ['M8 14a6 6 0 1 0 0-12 6 6 0 0 0 0 12z', 'M5.9 5.9l4.2 4.2', 'M10.1 5.9l-4.2 4.2'],
  check: ['M3.5 8.5l3 3 6-7'],
  pin: ['M5.5 2.5h5', 'M6.5 2.5v4L4 9h8L9.5 6.5v-4', 'M8 9v4.5'],
  warn: ['M8 2.5l6 11H2z', 'M8 7v3', 'M8 12v.01'],
}
const SVG_NS = 'http://www.w3.org/2000/svg'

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

function icon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'icon')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('aria-hidden', 'true')
  for (const [attribute, value] of [['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.4'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) {
    svg.setAttribute(attribute, value)
  }
  for (const d of ICONS[name]) {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}

function button(label, dataset, { variant = 'secondary', className = '', iconName = null, ariaLabel = null } = {}) {
  const node = element('button', `btn ${variant} ${className}`.trim())
  node.type = 'button'
  if (iconName) node.append(icon(iconName))
  if (label) node.append(element('span', 'btn-label', label))
  if (ariaLabel) node.setAttribute('aria-label', ariaLabel)
  Object.assign(node.dataset, dataset)
  return node
}

function chip(label, tone = '', iconName = null) {
  const node = element('span', `chip ${tone}`.trim())
  if (iconName) node.append(icon(iconName))
  node.append(element('span', '', label))
  return node
}

const nextId = prefix => `${prefix}-${++idSequence}`

function startedText(entry) {
  return entry.startedAt === null ? '' : `${text.started} ${formatAgo(entry.startedAt, Date.now(), locale)}`
}

function ruleLine(label, buttons) {
  const line = element('div', 'rule-line')
  line.setAttribute('role', 'group')
  if (label) {
    line.setAttribute('aria-label', label)
    line.append(element('span', 'rule-line-label', label))
  }
  line.append(...buttons)
  return line
}

function setDetailOpen(row, open) {
  row.node.classList.toggle('open', open)
  row.detail.hidden = !open
  row.toggle.setAttribute('aria-expanded', String(open))
}

function buildEntryRow(item) {
  const { key, entry, pinned } = item
  const name = entry.processName ?? text.unknownProcess
  const node = element('li', 'port-row')
  node.dataset.key = key
  node.dataset.port = String(entry.port)

  const main = element('div', 'row-main')
  const ident = element('div', 'ident')
  const head = element('div', 'head')
  head.append(element('span', 'name', name))
  if (entry.pid !== null) head.append(element('span', 'pid', `pid ${entry.pid}`))
  const meta = element('div', 'meta')
  meta.append(isLanReachable(entry) ? chip(copy.lanShort, 'warn', 'warn') : chip(text.bind[entry.bind]))
  if (entry.via) meta.append(chip(text.via[entry.via]))
  const started = element('span', 'started', startedText(entry))
  started.hidden = entry.startedAt === null
  meta.append(started)
  ident.append(head, meta)

  const actions = element('div', 'actions')
  if (isOpenable(entry)) {
    actions.append(button(text.openShort, { key, action: 'open' }, { variant: 'primary', className: 'open', iconName: 'external', ariaLabel: `${text.open} :${entry.port}` }))
  }
  if (isTerminable(entry)) {
    actions.append(button(text.end, { key, action: 'end' }, { variant: 'danger', className: 'end', iconName: 'stop', ariaLabel: `${text.end} ${name} :${entry.port}` }))
  }
  const detail = element('div', 'row-detail')
  detail.id = nextId('detail')
  const toggle = button('', { key, action: 'details' }, { variant: 'ghost', className: 'details-toggle icon-only', iconName: 'chevron', ariaLabel: copy.moreFor(entry.port) })
  toggle.setAttribute('aria-controls', detail.id)
  actions.append(toggle)
  main.append(element('strong', 'port', `:${entry.port}`), ident, actions)

  if (isLanReachable(entry)) detail.append(element('p', 'warning', text.lan))
  if (entry.knownService) detail.append(element('p', 'note', text.services[entry.knownService] ?? entry.knownService))
  if (pinned) {
    detail.append(ruleLine(null, [button(copy.unpin, { key, action: 'unpin' }, { className: 'small', iconName: 'pin' })]))
  } else {
    const rules = rulesFor(entry)
    detail.append(
      ruleLine(copy.pinAs, rules.map(rule => button(copy.ruleShort[rule.kind], { key, action: 'pin', kind: rule.kind }, { className: 'small', ariaLabel: copy.pin[rule.kind] }))),
      ruleLine(copy.ignoreAs, rules.map(rule => button(copy.ruleShort[rule.kind], { key, action: 'ignore', kind: rule.kind }, { className: 'small', ariaLabel: copy.ignore[rule.kind] }))),
    )
  }
  node.append(main, detail)
  const row = { node, started, detail, toggle }
  setDetailOpen(row, openDetails.has(key))
  return row
}

function buildAbsentRow(item) {
  const node = element('li', 'port-row absent')
  node.dataset.key = item.key
  const main = element('div', 'row-main')
  const ident = element('div', 'ident')
  const head = element('div', 'head')
  if (item.rule.kind !== 'port') head.append(element('span', 'name', item.rule.name))
  const meta = element('div', 'meta')
  meta.append(chip(copy.notRunning))
  ident.append(head, meta)
  const actions = element('div', 'actions')
  actions.append(button(copy.unpin, { key: item.key, action: 'unpin-rule', rule: ruleKey(item.rule) }, { className: 'small', iconName: 'pin' }))
  main.append(element('strong', 'port', item.rule.port === undefined ? '' : `:${item.rule.port}`), ident, actions)
  node.append(main)
  return { node, started: null }
}

function signatureOf(item) {
  return item.type === 'entry' ? `${entrySignature(item.entry)}\u0000${item.pinned}` : item.key
}

const FOCUS_KEYS = ['key', 'action', 'kind', 'groupToggle', 'groupMore']
const dataAttribute = name => `data-${name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`

function focusedControl() {
  const active = document.activeElement
  if (!(active instanceof HTMLElement) || !groupsRoot.contains(active)) return null
  const focus = FOCUS_KEYS.filter(name => active.dataset[name] !== undefined).map(name => [name, active.dataset[name]])
  return focus.length > 0 ? focus : null
}

function restoreFocus(focus) {
  if (!focus) return
  groupsRoot.querySelector(focus.map(([name, value]) => `[${dataAttribute(name)}="${CSS.escape(value)}"]`).join(''))?.focus()
}

const isCollapsed = id => isGroupCollapsed(prefs, id) || sessionCollapsed.has(id)

function sectionFor(group) {
  let section = sections.get(group.id)
  if (!section) {
    const node = element('section', 'group')
    node.dataset.group = group.id
    const heading = element('h2', 'group-title')
    const toggle = element('button', 'group-toggle')
    toggle.type = 'button'
    toggle.dataset.groupToggle = group.id
    const name = element('span', 'group-name')
    const count = element('span', 'group-count')
    toggle.append(icon('chevron'), name, count)
    heading.append(toggle)
    const list = element('ul', 'rows')
    list.id = nextId('group')
    toggle.setAttribute('aria-controls', list.id)
    const more = button('', { groupMore: group.id }, { variant: 'ghost', className: 'show-more small' })
    node.append(heading, list, more)
    section = { node, heading, toggle, name, count, list, more }
  }
  const titled = group.title !== null
  const collapsed = titled && isCollapsed(group.id)
  section.heading.hidden = !titled
  section.name.textContent = group.title ?? ''
  section.count.textContent = copy.groupCount(group.items.length)
  section.toggle.setAttribute('aria-expanded', String(!collapsed))
  section.list.hidden = collapsed
  const hiddenCount = expandedGroups.has(group.id) ? 0 : Math.max(0, group.items.length - GROUP_ROW_LIMIT)
  section.more.hidden = collapsed || group.items.length <= GROUP_ROW_LIMIT
  section.more.textContent = hiddenCount > 0 ? copy.showAll(hiddenCount) : copy.showLess
  return section
}

function visibleItems(group) {
  return expandedGroups.has(group.id) ? group.items : group.items.slice(0, GROUP_ROW_LIMIT)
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
    for (const item of group.items) if (item.type === 'entry') entries.set(item.key, item.entry)
    for (const item of visibleItems(group)) {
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
    item.append(element('span', 'rule-label', ruleLabel(rule, locale)), button(copy.unignore, { action: 'unignore', rule: ruleKey(rule) }, { className: 'small' }))
    return item
  })
  ignoredList.replaceChildren(...(items.length > 0 ? items : [element('li', 'ignored-empty', copy.noIgnoredRules)]))
  if (focusRule) (ignoredList.querySelector('button') ?? ignoredSummary).focus()
}

function syncToolbar() {
  let active = 0
  for (const chipButton of document.querySelectorAll('[data-filter]')) {
    const on = prefs.view[chipButton.dataset.filter] === true
    if (on) active += 1
    chipButton.setAttribute('aria-pressed', String(on))
  }
  filtersToggleLabel.textContent = active > 0 ? copy.activeFilters(active) : copy.filters
  filtersToggle.dataset.active = String(active > 0)
  for (const radio of groupRadios.querySelectorAll('[role="radio"]')) {
    const checked = radio.dataset.value === prefs.view.groupBy
    radio.setAttribute('aria-checked', String(checked))
    radio.tabIndex = checked ? 0 : -1
  }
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
    refreshLabel.textContent = busy ? text.refreshing : text.refresh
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
  details: key => {
    const row = rows.get(key)
    if (!row?.detail) return
    const open = !openDetails.has(key)
    if (open) openDetails.add(key)
    else openDetails.delete(key)
    setDetailOpen(row, open)
  },
}

function toggleGroup(id) {
  if (sessionCollapsed.delete(id)) return renderView()
  const next = toggleCollapsed(prefs, id)
  if (next.view.collapsed !== prefs.view.collapsed) return applyPrefs(next)
  sessionCollapsed.add(id)
  renderView()
}

groupsRoot.addEventListener('click', event => {
  if (!(event.target instanceof Element)) return
  const groupToggle = event.target.closest('button[data-group-toggle]')
  if (groupToggle) return toggleGroup(groupToggle.dataset.groupToggle)
  const more = event.target.closest('button[data-group-more]')
  if (more) {
    const id = more.dataset.groupMore
    if (!expandedGroups.delete(id)) expandedGroups.add(id)
    renderView()
    return
  }
  const target = event.target.closest('button[data-action]')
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

for (const chipButton of document.querySelectorAll('[data-filter]')) {
  chipButton.addEventListener('click', () => {
    const filter = chipButton.dataset.filter
    applyPrefs({ ...prefs, view: { ...prefs.view, [filter]: prefs.view[filter] !== true } })
  })
}
filtersToggle.addEventListener('click', () => {
  const open = filtersPanel.hidden
  filtersPanel.hidden = !open
  filtersToggle.setAttribute('aria-expanded', String(open))
})

const selectGroupBy = value => {
  if (GROUP_BY.includes(value) && value !== prefs.view.groupBy) applyPrefs({ ...prefs, view: { ...prefs.view, groupBy: value } })
}
groupRadios.addEventListener('click', event => {
  const radio = event.target instanceof Element ? event.target.closest('[role="radio"]') : null
  if (radio) selectGroupBy(radio.dataset.value)
})
groupRadios.addEventListener('keydown', event => {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
  if (step === undefined) return
  event.preventDefault()
  const at = GROUP_BY.indexOf(prefs.view.groupBy)
  const value = GROUP_BY[(at + step + GROUP_BY.length) % GROUP_BY.length]
  selectGroupBy(value)
  groupRadios.querySelector(`[data-value="${CSS.escape(value)}"]`)?.focus()
})

document.querySelector('#title').textContent = text.title
document.title = text.title
document.querySelector('#search-label').textContent = copy.search
searchInput.placeholder = copy.searchPlaceholder
document.querySelector('#filters-label').textContent = copy.filters
for (const filter of VIEW_FILTERS) document.querySelector(`[data-filter-label="${filter}"]`).textContent = copy[filter]
document.querySelector('#group-label').textContent = copy.groupBy
groupRadios.replaceChildren(...GROUP_BY.map(value => {
  const radio = element('button', '', copy.groups[value])
  radio.type = 'button'
  radio.setAttribute('role', 'radio')
  radio.dataset.value = value
  return radio
}))
for (const slot of document.querySelectorAll('[data-icon]')) slot.replaceWith(icon(slot.dataset.icon))
filtersToggleLabel.textContent = copy.filters
refreshLabel.textContent = text.refresh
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
