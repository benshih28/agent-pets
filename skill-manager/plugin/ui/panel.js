/* global document, window, navigator, Option */
import { en, zh } from './locales.js'
import { displayText, mergeEntries, readDocument, scanFile, scanFolder, summaryOf, validCatalog } from './catalog.js'
import { agentLabels, filterHostSkills, groupHostSkills, readHostCatalog } from './host-catalog.js'

const api = window.agentPetsPlugin
const get = selector => document.querySelector(selector)
const search = get('#search')
const source = get('#source')
const list = get('#list')
const destination = get('#destination')
const form = get('#import-form')
const status = get('#status')
const visibility = get('#visibility')
const visibilityOptions = get('#visibility-options')
const visibilityKey = 'hidden-ai-tools'
const hiddenAgents = new Set()
const visibilityTouched = new Set()
let visibilityRead = false
let visibilityError = ''
let visibilityWrites = Promise.resolve()
let copy = navigator.language.startsWith('zh') ? zh : en
const sources = {
  codex: '~/.codex/skills',
  claude: '~/.claude/skills',
  gemini: '~/.gemini/skills',
  opencode: '~/.config/opencode/skills',
  shared: '~/.agents/skills',
}
const catalogs = new Map()
const filters = { host: '', manual: '' }
const pageSize = 60
const unreadLimit = 20
let mode = 'host'
let visibleCount = pageSize
let hostCatalog = null
let hostLoading = false
let hostError = ''
let busy = false
let manualNotice = []

const sourceLabel = id => id === 'shared' ? copy.shared : agentLabels[id]

function filterOptions() {
  const manual = mode === 'manual'
  const label = manual ? copy.all : copy.allAgents
  source.replaceChildren(new Option(label, ''))
  source.setAttribute('aria-label', label)
  for (const id of Object.keys(manual ? sources : agentLabels)) {
    if (!manual && hiddenAgents.has(id)) continue
    source.add(new Option(manual ? sourceLabel(id) : agentLabels[id], id))
  }
  source.value = filters[mode]
  const placeholder = manual ? copy.search : copy.hostSearch
  search.placeholder = placeholder
  search.setAttribute('aria-label', placeholder)
}

function localize() {
  document.documentElement.lang = copy === zh ? 'zh-Hant' : 'en'
  filterOptions()
  const previousDestination = destination.value
  destination.replaceChildren(...Object.keys(sources).map(id => new Option(sourceLabel(id), id)))
  destination.value = previousDestination || 'codex'
  get('#modes').setAttribute('aria-label', copy.mode)
  for (const [selector, key] of Object.entries({
    '#host-mode': 'hostMode', '#manual-mode': 'manualMode', '#refresh span': 'refresh', '#more': 'more',
    '#import span': 'import', '[for=destination]': 'destination', '#formats': 'formats',
    '#choose': 'choose', '#choose-file': 'chooseFile', '#cancel': 'cancel',
    '#visibility-label': 'visibility', '#visibility-note': 'visibilityNote',
  })) get(selector).textContent = copy[key]
  renderVisibilityStatus()
}

function renderVisibilityStatus() {
  get('#visibility-status').textContent = copy[visibilityError] ?? ''
}

function syncVisibility() {
  const inputs = [...visibilityOptions.elements]
  for (const input of inputs) input.checked = !hiddenAgents.has(input.value)
  const selected = inputs.filter(input => input.checked).length
  get('#visibility-count').textContent = `${selected}/${inputs.length}`
  if (hiddenAgents.has(filters.host)) filters.host = ''
  if (mode === 'host') {
    filterOptions()
    visibleCount = pageSize
    render()
  }
}

async function readSaved(key, errorKey) {
  try {
    const saved = await api.storage.get(key)
    if (typeof saved?.found === 'boolean') return saved
  } catch (error) {
    throw new Error(errorKey, { cause: error })
  }
  throw new Error(errorKey)
}

async function readSavedVisibility() {
  const { found, value } = await readSaved(visibilityKey, 'visibilityLoadFailed')
  if (found) {
    if (!Array.isArray(value) || !value.every(id => typeof id === 'string')) throw new Error('visibilityInvalid')
    for (const id of value) {
      if (!visibilityTouched.has(id)) hiddenAgents.add(id)
    }
  }
  visibilityRead = true
  visibilityTouched.clear()
}

async function loadVisibility() {
  try {
    await readSavedVisibility()
  } catch (error) {
    visibilityError = error.message
    renderVisibilityStatus()
  }
  for (const [id, name] of Object.entries(agentLabels)) {
    const label = document.createElement('label')
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.value = id
    label.append(input, name)
    visibilityOptions.append(label)
  }
  visibilityOptions.disabled = false
  syncVisibility()
}

visibilityOptions.onchange = ({ target: { checked, value } }) => {
  if (!visibilityRead) visibilityTouched.add(value)
  if (checked) hiddenAgents.delete(value)
  else hiddenAgents.add(value)
  syncVisibility()

  visibilityWrites = visibilityWrites.then(async () => {
    if (!visibilityRead) {
      try {
        await readSavedVisibility()
        syncVisibility()
      } catch (error) {
        visibilityError = error.message === 'visibilityInvalid' ? 'visibilityInvalid' : 'visibilityReadBeforeSaveFailed'
        renderVisibilityStatus()
        return
      }
    }
    try {
      await api.storage.set(visibilityKey, [...hiddenAgents])
      visibilityError = ''
    } catch {
      visibilityError = 'visibilitySaveFailed'
    }
    renderVisibilityStatus()
  })
}

function renderManualStatus() {
  status.textContent = manualNotice.map(key => copy[key]).join(' ')
}

function message(keys = [], error = false) {
  manualNotice = keys
  renderManualStatus()
  status.classList.toggle('error', error)
}

function hostLocation({ path, aliases }) {
  const location = document.createElement('li')
  const label = document.createElement('code')
  label.textContent = path
  const note = document.createElement('p')
  note.textContent = aliases.filter(({ agent }) => !hiddenAgents.has(agent))
    .map(({ agent, name }) => `${agentLabels[agent]}${name ? ` · ${name}` : ''}`).join(' / ')
  if (!aliases.length) note.textContent = copy.noAgents
  location.append(label, note)
  return location
}

function row(entry, index, id) {
  const item = get('#row').content.firstElementChild.cloneNode(true)
  const find = selector => item.querySelector(selector)
  const name = displayText(entry.name)
  const description = displayText(entry.description)
  find('.name').textContent = name
  const manual = id !== undefined
  const location = manual
    ? (entry.folder ? displayText(entry.folder) + '/SKILL.md' : 'SKILL.md')
    : (entry.places.find(({ aliases }) => aliases.some(({ agent }) => entry.agents.includes(agent))) ?? entry.places[0])?.path ?? ''
  const locationPath = find('.location-path')
  locationPath.textContent = location
  locationPath.title = location
  find('.location').hidden = !location
  const summaryDescription = find('.description')
  summaryDescription.textContent = description
  summaryDescription.hidden = !description
  if (!manual && entry.agents.length > 1) {
    const tags = find('.source')
    tags.hidden = false
    for (const agent of entry.agents) {
      const tag = document.createElement('span')
      tag.textContent = agentLabels[agent]
      tags.append(tag)
    }
  }
  if (!manual && entry.places.length > 1) {
    const more = find('.location-more')
    more.hidden = false
    more.textContent = copy.additionalLocations(entry.places.length - 1)
  }
  const detail = find('.detail')
  detail.id = 'skill-' + index
  find('.detail p').textContent = description || copy.missing
  if (manual) {
    find('.detail > code').textContent = location
  } else {
    find('.detail > code').hidden = true
    const places = find('.places')
    places.hidden = false
    places.replaceChildren(...entry.places.map(hostLocation))
  }
  const summary = find('.summary')
  summary.title = name
  const expand = find('.expand')
  expand.setAttribute('aria-label', copy.details + ' · ' + name)
  for (const button of [summary, expand]) {
    button.setAttribute('aria-controls', detail.id)
    button.onclick = () => {
      detail.hidden = !detail.hidden
      item.classList.toggle('expanded', !detail.hidden)
      for (const toggle of [summary, expand]) toggle.setAttribute('aria-expanded', String(!detail.hidden))
    }
  }
  if (!manual) {
    find('.detail .actions').hidden = true
    return item
  }
  const view = find('.view')
  const text = find('textarea')
  view.hidden = !entry.file
  view.textContent = copy.view
  view.onclick = async () => {
    try {
      if (text.hidden) text.value = await readDocument(entry.file)
      else text.value = ''
      text.hidden = !text.hidden
      view.textContent = text.hidden ? copy.view : copy.hide
      view.setAttribute('aria-expanded', String(!text.hidden))
    } catch {
      message(['unreadable'], true)
    }
  }
  find('.forget').textContent = copy.forget
  find('.forget').onclick = () => run(async () => {
    const entries = await loadCatalog(id)
    await save(id, entries.filter(other => other !== entry))
    message(['removed'])
    render()
  })
  return item
}

function manualMatches(query) {
  const groups = []
  let total = 0
  for (const id of Object.keys(sources)) {
    if (source.value && id !== source.value) continue
    const entries = catalogs.get(id) ?? []
    total += entries.length
    const matches = entries.filter(entry => [entry.name, entry.description, entry.folder].some(s => displayText(s).toLowerCase().includes(query)))
    matches.sort((a, b) => a.name.localeCompare(b.name))
    if (matches.length) groups.push([id, matches])
  }
  return { groups, total }
}

function hostMatches(query) {
  const { matches, total } = filterHostSkills(hostCatalog?.skills ?? [], source.value, query, hiddenAgents)
  return { groups: groupHostSkills(matches), total }
}

function renderGroup(id, count) {
  const key = `group-${mode}-${id}`
  let group = document.getElementById(key)
  if (!group) {
    group = get('#group').content.firstElementChild.cloneNode(true)
    group.id = key
    const heading = group.querySelector('.group-heading')
    heading.id = key + '-heading'
    group.setAttribute('aria-labelledby', heading.id)
    group.querySelector('.group-name').textContent = mode === 'manual' ? sourceLabel(id) : agentLabels[id] ?? copy[id]
    group.querySelector('.group-count').textContent = String(count)
    list.append(group)
  }
  return group.querySelector('.skill-rows')
}

function render(appendFrom) {
  const manual = mode === 'manual'
  const query = search.value.trim().toLowerCase()
  const { groups, total } = manual ? manualMatches(query) : hostMatches(query)
  const matchCount = groups.reduce((sum, [, entries]) => sum + entries.length, 0)
  const count = query ? `${matchCount} / ${total}` : total
  get('#count').textContent = manual || hostCatalog ? `${copy.count} (${count})` : copy.count
  const rows = []
  if (appendFrom === undefined) list.replaceChildren()
  let offset = 0
  for (const [id, entries] of groups) {
    const start = Math.max(0, (appendFrom ?? 0) - offset)
    const end = Math.min(entries.length, visibleCount - offset)
    if (start < end) {
      const visible = entries.slice(start, end).map((entry, index) => row(entry, offset + start + index, manual ? id : undefined))
      renderGroup(id, entries.length).append(...visible)
      rows.push(...visible)
    }
    offset += entries.length
  }
  get('#more').hidden = visibleCount >= matchCount
  const empty = manual ? copy.empty : hostCatalog?.skills.length ? copy.visibilityEmpty : copy.hostEmpty
  get('#empty').textContent = matchCount || (!manual && !hostCatalog) ? ''
    : query || source.value ? copy.noMatch : empty
  get('#help').textContent = manual ? copy.help : copy.hostHelp
  return rows
}

function renderHostState() {
  const host = mode === 'host'
  const indicator = get('#host-status')
  indicator.hidden = !host
  indicator.classList.toggle('error', Boolean(hostError) && !hostLoading)
  indicator.textContent = hostLoading ? copy.loading
    : [copy[hostError], hostError && hostCatalog ? copy.previous : ''].filter(Boolean).join(' ')
  get('#refresh').disabled = hostLoading
  const truncated = get('#truncated')
  truncated.hidden = !host || !hostCatalog?.truncated
  truncated.textContent = copy.truncated
  const unread = hostCatalog?.unread ?? []
  const details = get('#unread')
  details.hidden = !host || !unread.length
  details.querySelector('summary').textContent = copy.unread(unread.length)
  details.querySelector('ol').replaceChildren(...unread.slice(0, unreadLimit).map(path => {
    const item = document.createElement('li')
    item.textContent = path
    return item
  }))
  details.querySelector('p').textContent = unread.length > unreadLimit ? copy.unreadLimited(unreadLimit) : ''
}

async function refreshHost() {
  if (hostLoading) return
  if (typeof api.skills?.list !== 'function') {
    hostError = 'hostUnsupported'
    renderHostState()
    return
  }
  hostLoading = true
  hostError = ''
  renderHostState()
  try {
    hostCatalog = readHostCatalog(await api.skills.list())
    if (mode === 'host') {
      visibleCount = pageSize
      render()
    }
  } catch (error) {
    const code = error?.code
    hostError = code === 'rate_limited' ? 'hostRate' : code === 'not_permitted' ? 'hostPermission' : 'hostUnavailable'
    if (code === 'not_permitted' || code === 'disabled') {
      hostCatalog = null
      if (mode === 'host') render()
    }
  } finally {
    hostLoading = false
    renderHostState()
  }
}

function setMode(next) {
  mode = next
  visibleCount = pageSize
  const manual = mode === 'manual'
  get('#host-mode').setAttribute('aria-pressed', String(!manual))
  get('#manual-mode').setAttribute('aria-pressed', String(manual))
  get('#refresh').hidden = manual
  get('#import').hidden = !manual
  get('#visibility-toggle').hidden = manual
  if (manual && visibility.matches(':popover-open')) visibility.hidePopover()
  status.hidden = !manual
  if (!manual) {
    form.hidden = true
    get('#import').setAttribute('aria-expanded', 'false')
  }
  filterOptions()
  renderHostState()
  render()
}

function toggleImport(show) {
  form.hidden = !show
  get('#import').setAttribute('aria-expanded', String(show))
  if (show) {
    destination.value = source.value || 'codex'
    destination.onchange()
    destination.focus()
  } else get('#import').focus()
}

async function run(task) {
  if (busy) return
  busy = true
  message()
  document.body.setAttribute('aria-busy', 'true')
  get('#choose').disabled = true
  get('#choose-file').disabled = true
  try {
    await task()
  } catch (error) {
    const key = error?.code ?? error?.message
    message([Object.hasOwn(copy, key) && typeof copy[key] === 'string' ? key : 'failed'], true)
  } finally {
    document.body.removeAttribute('aria-busy')
    get('#choose').disabled = false
    get('#choose-file').disabled = false
    busy = false
  }
}

async function loadCatalog(id) {
  if (catalogs.has(id)) return catalogs.get(id)
  const { found, value } = await readSaved('catalog-' + id, 'catalogReadFailed')
  if (found && !validCatalog(value)) throw new Error('catalogInvalid')
  const entries = found ? value : []
  catalogs.set(id, entries)
  return entries
}

async function save(id, entries) {
  if (entries.length) await api.storage.set('catalog-' + id, summaryOf(entries))
  else await api.storage.remove('catalog-' + id)
  catalogs.set(id, entries)
}

localize()
setMode('host')
get('#host-mode').onclick = () => { if (mode !== 'host') setMode('host') }
get('#manual-mode').onclick = () => { if (mode !== 'manual') setMode('manual') }
get('#refresh').onclick = refreshHost
get('#more').onclick = () => {
  const from = visibleCount
  visibleCount += pageSize
  render(from)[0]?.querySelector('.summary').focus()
}
search.oninput = () => {
  visibleCount = pageSize
  render()
}
source.onchange = () => {
  filters[mode] = source.value
  visibleCount = pageSize
  if (mode === 'manual') {
    message()
    if (!form.hidden) toggleImport(false)
  }
  render()
}
destination.onchange = () => { get('#hint').textContent = sources[destination.value] }
get('#import').onclick = () => { if (!busy) toggleImport(form.hidden) }
get('#cancel').onclick = () => toggleImport(false)
get('#choose').onclick = () => get('#folder').click()
get('#choose-file').onclick = () => get('#document').click()
get('#folder').onchange = get('#document').onchange = event => run(async () => {
  const picker = event.target
  if (!picker.files.length) return
  const id = destination.value
  message(['loading'])
  try {
    const isFolder = picker.webkitdirectory
    const scan = isFolder ? await scanFolder(picker.files) : await scanFile(picker.files[0])
    const warnings = []
    if (scan.skipped && scan.entries.length) warnings.push('skipped')
    if (scan.unsupported) warnings.push('unsupported')
    if (isFolder && !scan.single) warnings.push('links')
    if (isFolder && !scan.entries.length) {
      message([scan.skipped ? 'unreadable' : 'emptyFolder', ...warnings], true)
      return
    }
    const needsRecovery = !catalogs.has(id)
    const previous = await loadCatalog(id)
    if (needsRecovery && mode === 'manual') render()
    const next = mergeEntries(previous, scan)
    await save(id, next)
    if (mode === 'manual') {
      search.value = ''
      if (source.value) source.value = filters.manual = id
      visibleCount = pageSize
      toggleImport(false)
      render()
    }
    message(warnings, scan.skipped > 0)
  } finally {
    picker.value = ''
  }
})

const applyTheme = theme => { document.documentElement.style.colorScheme = theme.mode }
api.theme.onDidChange(applyTheme)
api.theme.get().then(applyTheme).catch(() => {})
if (api.locale) {
  const applyLocale = locale => {
    const next = locale === 'zh-TW' ? zh : en
    if (copy === next) return
    copy = next
    localize()
    renderManualStatus()
    renderHostState()
    render()
  }
  let localeChanged = false
  api.locale.onDidChange(locale => {
    localeChanged = true
    applyLocale(locale)
  })
  api.locale.get().then(locale => { if (!localeChanged) applyLocale(locale) }).catch(() => {})
}
void loadVisibility().then(refreshHost)
run(async () => {
  const warnings = new Set()
  for (const id of Object.keys(sources)) {
    try {
      await loadCatalog(id)
    } catch (error) {
      warnings.add(error.message === 'catalogInvalid' ? 'catalogInvalid' : 'restore')
    }
  }
  if (warnings.size) message([...warnings], true)
  if (mode === 'manual') render()
})
