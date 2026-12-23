const api = window.agentPetsPlugin
const TEXT = {
  'zh-TW': {
    usage: '今天的 token', quota: '額度', turns: '最近的回合', none: '沒有資料', failed: '讀取失敗',
    success: '完成', error: '失敗', interrupted: '中斷', session: '五小時', weekly: '每週', other: '其他',
  },
  'en-US': {
    usage: 'Tokens today', quota: 'Quota', turns: 'Recent turns', none: 'No data', failed: 'Could not read',
    success: 'Done', error: 'Failed', interrupted: 'Interrupted', session: 'Session', weekly: 'Weekly', other: 'Other',
  },
}
let locale = 'en-US'
const text = key => TEXT[locale][key]

function show(id, rows) {
  const items = (rows.length ? rows : [[text('none'), '']]).map(cells => {
    const item = document.createElement('li')
    for (const cell of cells) item.append(Object.assign(document.createElement('span'), { textContent: cell }))
    return item
  })
  document.getElementById(id).replaceChildren(...items)
}

const readers = {
  async usage() {
    // "today" is decided by the host, so ask for a small range first and keep today's rows.
    const day = offset => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
    const { today, rows } = await api.usage.list({ grain: 'day', from: day(-1), to: day(1) })
    return rows.filter(row => row.date === today).map(row =>
      [`${row.agent} · ${row.model}`, (row.input + row.output + row.cacheRead + row.cacheWrite).toLocaleString(locale)])
  },
  async quota() {
    const { providers } = await api.quota.get()
    return providers.flatMap(provider => provider.windows.map(item =>
      [`${provider.agent} · ${text(item.id.startsWith('other') ? 'other' : item.id)}`, `${Math.round(item.usedPercent)}%`]))
  },
  async turns() {
    const { rows } = await api.turns.list()
    return rows.slice(-10).reverse().map(turn =>
      [`${turn.agent} · ${text(turn.outcome)}`, new Date(turn.endedAt).toLocaleTimeString(locale)])
  },
}

async function refresh(id) {
  try {
    show(id, await readers[id]())
  } catch (error) {
    show(id, [[text('failed'), error?.code ?? '']])
  }
}

function render() {
  document.documentElement.lang = locale
  for (const heading of document.querySelectorAll('[data-text]')) heading.textContent = text(heading.dataset.text)
  for (const id of Object.keys(readers)) void refresh(id)
}

const applyMode = theme => { document.documentElement.style.colorScheme = theme.mode }
api.theme.onDidChange(applyMode)
api.theme.get().then(applyMode).catch(() => {})

// Subscribe first, then read, so no change is missed in between.
for (const id of Object.keys(readers)) api[id].onChange(() => { void refresh(id) })
api.locale.onDidChange(value => { locale = value; render() })
locale = await api.locale.get()
render()
