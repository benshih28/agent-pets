const api = window.agentPetsPlugin
const list = document.querySelector('#list')
const status = document.querySelector('#status')
const refresh = document.querySelector('#refresh')

const TEXT = {
  'zh-TW': {
    title: '本機連接埠',
    refresh: '重新整理',
    empty: '目前沒有正在監聽的連接埠。',
    open: '在瀏覽器開啟',
    end: '結束',
    experimental: '實驗性',
    lan: '區網可連線：同一個網路的人都連得到這個服務。建議改綁 127.0.0.1。',
    unknownProcess: '其他使用者或系統的程序',
    started: '啟動於',
    via: { wsl: '經由 WSL 轉發', container: '經由容器轉發' },
    bind: { loopback: '僅本機', all: '所有網路介面', other: '特定位址' },
    truncated: '清單過長，只顯示一部分。',
    error: '失敗：',
    opened: '已在瀏覽器開啟。',
    results: {
      terminated: '已結束。',
      still_listening: '程式已結束，但連接埠仍被占用（可能有其他程序在監聽）。',
      cancelled: '已取消。',
      gone: '這個程式已經不在了。',
    },
    services: {
      'airplay-receiver': 'AirPlay 接收器。可在「系統設定 → 一般 → AirDrop 與接力」關閉，請不要結束這個系統程序。',
    },
  },
  'en-US': {
    title: 'Local ports',
    refresh: 'Refresh',
    empty: 'Nothing is listening right now.',
    open: 'Open in browser',
    end: 'End',
    experimental: 'Experimental',
    lan: 'Reachable from your network: anyone on the same network can connect. Consider binding to 127.0.0.1.',
    unknownProcess: 'Another user or system process',
    started: 'Started',
    via: { wsl: 'Forwarded by WSL', container: 'Forwarded by a container runtime' },
    bind: { loopback: 'This computer only', all: 'All network interfaces', other: 'A specific address' },
    truncated: 'The list is long; only part of it is shown.',
    error: 'Failed: ',
    opened: 'Opened in your browser.',
    results: {
      terminated: 'Ended.',
      still_listening: 'The program ended, but the port is still in use (another process may be listening).',
      cancelled: 'Cancelled.',
      gone: 'That program is already gone.',
    },
    services: {
      'airplay-receiver': 'AirPlay Receiver. Turn it off in System Settings → General → AirDrop & Handoff instead of ending this system process.',
    },
  },
}
const locale = navigator.language.startsWith('zh') ? 'zh-TW' : 'en-US'
const text = TEXT[locale]
document.documentElement.lang = locale

// 由小到大；第一個「不超過該單位」的門檻決定顯示單位。
const UNITS = [['second', 60], ['minute', 60], ['hour', 24], ['day', Infinity]]
const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
function ago(startedAt) {
  let value = Math.max(0, (Date.now() - startedAt) / 1000)
  for (const [unit, size] of UNITS) {
    if (value < size) return relative.format(-Math.floor(value), unit)
    value /= size
  }
  return ''
}

const errorCode = error => String(error?.code ?? 'error')
const element = (tag, className, content) => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (content !== undefined) node.textContent = content
  return node
}
const openable = entry => entry.ownedByCurrentUser && entry.pid !== null && entry.knownService === null
  && (entry.bind === 'loopback' || entry.bind === 'all')
// 是否受保護由宿主判斷（process_protected）；這裡只隱藏明顯不能結束的項目，避免按了才失敗。
const terminable = entry => entry.ownedByCurrentUser && entry.pid !== null && entry.startedAt !== null
  && entry.via === null && entry.knownService === null

function render(snapshot) {
  const rows = snapshot.entries.map(entry => {
    const row = element('li', 'port-row')
    row.dataset.port = String(entry.port)
    const head = element('div', 'head')
    head.append(element('strong', 'port', `:${entry.port}`), element('span', 'name', entry.processName ?? text.unknownProcess))
    if (entry.pid !== null) head.append(element('span', 'pid', `pid ${entry.pid}`))
    row.append(head)

    const meta = [text.bind[entry.bind]]
    if (entry.startedAt !== null) meta.push(`${text.started} ${ago(entry.startedAt)}`)
    if (entry.via) meta.push(text.via[entry.via])
    if (snapshot.platformSupport === 'experimental') meta.push(text.experimental)
    row.append(element('div', 'meta', meta.join(' · ')))

    if (entry.bind === 'all') row.append(element('div', 'warning', text.lan))
    if (entry.knownService) row.append(element('div', 'note', text.services[entry.knownService] ?? entry.knownService))
    if (openable(entry)) {
      const button = element('button', 'open', text.open)
      button.type = 'button'
      button.addEventListener('click', () => open(entry.id))
      row.append(button)
    }
    if (terminable(entry)) {
      const button = element('button', 'end', text.end)
      button.type = 'button'
      button.addEventListener('click', () => end(entry.id))
      row.append(button)
    }
    return row
  })
  list.replaceChildren(...rows)
  status.textContent = snapshot.entries.length === 0 ? text.empty : snapshot.truncated ? text.truncated : ''
}

async function load() {
  try {
    render(await api.ports.list())
  } catch (error) {
    list.replaceChildren()
    status.textContent = `${text.error}${errorCode(error)}`
  }
}

async function open(id) {
  try {
    await api.ports.openInBrowser(id)
    status.textContent = text.opened
  } catch (error) {
    status.textContent = `${text.error}${errorCode(error)}`
  }
}

async function end(id) {
  try {
    const { result } = await api.ports.terminate(id)
    await load()
    status.textContent = text.results[result] ?? result
  } catch (error) {
    status.textContent = `${text.error}${errorCode(error)}`
  }
}

document.querySelector('#title').textContent = text.title
document.title = text.title
refresh.textContent = text.refresh
refresh.addEventListener('click', load)

const applyMode = theme => { document.documentElement.style.colorScheme = theme.mode }
api.theme.onDidChange(applyMode)
api.theme.get().then(applyMode).catch(() => {})

await load()
