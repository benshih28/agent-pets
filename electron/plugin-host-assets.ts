import type { PluginProtocolAssets } from './plugin-protocol.ts'
import { PLUGIN_RESOURCE_BOUNDS } from '#shared/types/plugin-resources.ts'
import { PLUGIN_COMMAND_ID_PATTERN, PLUGIN_ID_PATTERN } from '#shared/types/id-patterns.ts'

// 每個 Worker 由 data: URL 建立，origin 是各自獨立的 opaque origin；origin 鍵控的儲存（locks、OPFS、storage、cookieStore）因此全部拒絕或各自獨立。
export const PLUGIN_HOST_WORKER_SOURCE = String.raw`
const scope = self
const postToHost = scope.postMessage.bind(scope)
let pluginId = null
let pluginToken = null
let pluginModule = null
const pending = new Map()
let sequence = 0
let scheduleMinIntervalSec = ${PLUGIN_RESOURCE_BOUNDS.scheduleMinIntervalSeconds.default}
let scheduleEnabled = false
let agentStatusEnabled = false
const dataListeners = new Map()
const localeListeners = new Set()
const schedules = new Map()
const settingsListeners = new Set()
const statusListeners = new Set()
const uiListeners = new Set()
const commandListeners = new Set()
const themeListeners = new Set()
let scheduleSequence = 0
const blockedApis = [
  'indexedDB', 'caches', 'BroadcastChannel', 'Worker', 'SharedWorker', 'WebSocket',
  'EventSource', 'XMLHttpRequest', 'fetch', 'postMessage',
]
function removeCrossPluginApis() {
  const chain = []
  for (let current = scope; current; current = Object.getPrototypeOf(current)) chain.push(current)
  for (const name of blockedApis) {
    for (const owner of chain) {
      const descriptor = Object.getOwnPropertyDescriptor(owner, name)
      if (!descriptor) continue
      if (!descriptor.configurable && !('value' in descriptor && descriptor.writable)) return false
      try {
        Object.defineProperty(owner, name, { value: undefined, configurable: false, writable: false })
      } catch {
        return false
      }
    }
    try {
      if (!Object.hasOwn(scope, name)) Object.defineProperty(scope, name, { value: undefined, configurable: false, writable: false })
    } catch {
      return false
    }
    if (scope[name] !== undefined) return false
  }
  return true
}
function rpc(method, args) {
  const id = String(++sequence)
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    try { postToHost({ type: 'rpc', request: { id, method, args } }) } catch (error) {
      pending.delete(id)
      reject(error)
    }
  })
}
// Plugin callbacks may be async. A rejected promise or a sync throw is
// attributed to the plugin through its own log channel and never reaches the
// worker's unhandled-rejection path or the shared host.
function reportPluginError(label, error) {
  let text = label
  try { text += ': ' + String(error && error.message ? error.message : error).slice(0, 200) } catch {}
  rpc('log.error', [[text]]).catch(() => {})
}
function callSafely(label, callback, argument) {
  try {
    const result = callback(argument)
    if (result && typeof result.then === 'function') result.then(undefined, (error) => reportPluginError(label, error))
  } catch (error) {
    reportPluginError(label, error)
  }
}
const MAX_SCHEDULES = 16
scope.addEventListener('unhandledrejection', (event) => {
  try { event.preventDefault() } catch {}
  reportPluginError('unhandled rejection', event.reason)
})
function setScheduleMinInterval(value) {
  if (Number.isSafeInteger(value) && value >= ${PLUGIN_RESOURCE_BOUNDS.scheduleMinIntervalSeconds.min} && value <= ${PLUGIN_RESOURCE_BOUNDS.scheduleMinIntervalSeconds.max}) scheduleMinIntervalSec = value
}
function clearSchedules() {
  for (const timer of schedules.values()) clearInterval(timer)
  schedules.clear()
}
// 只有宣告了權限的主題會在啟動時登記，所以查不到就是沒有權限。
function onDataChange(topic) {
  return (callback) => {
    const listeners = dataListeners.get(topic)
    if (!listeners) throw Object.assign(new Error('not_permitted'), { code: 'not_permitted' })
    if (typeof callback !== 'function') throw Object.assign(new Error('invalid_request'), { code: 'invalid_request' })
    listeners.add(callback)
    return () => listeners.delete(callback)
  }
}
const api = Object.freeze({
  usage: Object.freeze({ list: (query) => rpc('usage.list', [query]), onChange: onDataChange('usage') }),
  quota: Object.freeze({ get: () => rpc('quota.get', []), onChange: onDataChange('quota') }),
  turns: Object.freeze({
    list: (cursor) => rpc('turns.list', cursor === undefined ? [] : [cursor]),
    onChange: onDataChange('turns'),
  }),
  skills: Object.freeze({ list: () => rpc('skills.list', []) }),
  locale: Object.freeze({
    get: () => rpc('locale.get', []),
    onDidChange: (callback) => {
      if (typeof callback !== 'function') throw Object.assign(new Error('invalid_request'), { code: 'invalid_request' })
      localeListeners.add(callback)
      return () => localeListeners.delete(callback)
    },
  }),
  feed: Object.freeze({ notify: (item) => rpc('feed.notify', [item]) }),
  badge: Object.freeze({ set: (badge) => rpc('badge.set', [badge]) }),
  pet: Object.freeze({
    react: (reaction, options) => rpc('pet.react', options === undefined ? [reaction] : [reaction, options]),
    status: () => rpc('pet.status', []),
    onStatusChange: (callback) => {
      if (!agentStatusEnabled) throw Object.assign(new Error('not_permitted'), { code: 'not_permitted' })
      if (typeof callback !== 'function') throw Object.assign(new Error('invalid_request'), { code: 'invalid_request' })
      statusListeners.add(callback)
      return () => statusListeners.delete(callback)
    },
  }),
  ports: Object.freeze({ list: () => rpc('ports.list', []) }),
  agent: Object.freeze({ emit: (event) => rpc('agent.emit', [event]) }),
  net: Object.freeze({
    fetch: (url, options) => rpc('net.fetch', options === undefined ? [url] : [url, options]),
    requestHost: (host, reason) => rpc('net.requestHost', [host, reason]),
  }),
  secrets: Object.freeze({ get: (key) => rpc('secrets.get', [key]) }),
  settings: Object.freeze({
    get: () => rpc('settings.get', []),
    onChange: (callback) => {
      if (typeof callback !== 'function') throw Object.assign(new Error('invalid_request'), { code: 'invalid_request' })
      settingsListeners.add(callback)
      return () => settingsListeners.delete(callback)
    },
  }),
  schedule: Object.freeze({
    every: (seconds, callback) => {
      if (!scheduleEnabled) throw Object.assign(new Error('not_permitted'), { code: 'not_permitted' })
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 2_147_483 || typeof callback !== 'function') {
        throw Object.assign(new Error('schedule_invalid'), { code: 'schedule_invalid' })
      }
      if (schedules.size >= MAX_SCHEDULES) throw Object.assign(new Error('schedule_invalid'), { code: 'schedule_invalid' })
      const interval = Math.max(scheduleMinIntervalSec, Math.ceil(seconds)) * 1000
      const id = String(++scheduleSequence)
      let running = false
      const timer = setInterval(() => {
        // Skip a tick while the previous async run is still going so a slow
        // callback cannot stack up.
        if (running) return
        running = true
        try {
          const result = callback()
          if (result && typeof result.then === 'function') {
            result.then(undefined, (error) => reportPluginError('schedule', error)).finally(() => { running = false })
            return
          }
        } catch (error) {
          reportPluginError('schedule', error)
        }
        running = false
      }, interval)
      schedules.set(id, timer)
      return () => { clearInterval(timer); schedules.delete(id) }
    },
  }),
  storage: Object.freeze({
    get: (key) => rpc('storage.get', [key]),
    set: (key, value) => rpc('storage.set', [key, value]),
    remove: (key) => rpc('storage.remove', [key]),
  }),
  log: Object.freeze({
    info: (...values) => rpc('log.info', [values]),
    warn: (...values) => rpc('log.warn', [values]),
    error: (...values) => rpc('log.error', [values]),
  }),
  commands: Object.freeze({
    onInvoke: (callback) => {
      if (typeof callback !== 'function') throw Object.assign(new Error('invalid_request'), { code: 'invalid_request' })
      commandListeners.add(callback)
      return () => commandListeners.delete(callback)
    },
  }),
  theme: Object.freeze({
    get: () => rpc('theme.get', []),
    onDidChange: (callback) => {
      if (typeof callback !== 'function') throw Object.assign(new Error('invalid_request'), { code: 'invalid_request' })
      themeListeners.add(callback)
      return () => themeListeners.delete(callback)
    },
  }),
  ui: Object.freeze({
    postMessage: (value) => rpc('ui.postMessage', [value]),
    onMessage: (callback) => {
      if (typeof callback !== 'function') throw Object.assign(new Error('invalid_request'), { code: 'invalid_request' })
      uiListeners.add(callback)
      return () => uiListeners.delete(callback)
    },
  }),
})
scope.onmessage = async ({ data }) => {
  if (!data || typeof data !== 'object') return
    if (data.type === 'activate' && pluginId === null) {
    const id = data.pluginId
    const entry = data.entry
    const token = data.token
    if (typeof id !== 'string' || !${PLUGIN_ID_PATTERN}.test(id)
      || typeof token !== 'string' || !/^[a-f0-9-]{36}$/.test(token)
      || typeof entry !== 'string' || !/^(?!\/)(?!.*(?:^|\/)\.\.?\/)[^\\:]+\.js$/.test(entry)) return
    pluginId = id
    pluginToken = token
    setScheduleMinInterval(data.scheduleMinIntervalSec)
    scheduleEnabled = data.scheduleEnabled === true
    agentStatusEnabled = data.agentStatusEnabled === true
    if (Array.isArray(data.dataTopics)) for (const topic of data.dataTopics) dataListeners.set(topic, new Set())
    try {
      if (scope.origin !== 'null' || !removeCrossPluginApis()) throw new TypeError('Plugin isolation could not be established')
      pluginModule = await import('agent-pets://plugin/' + pluginToken + '/' + entry)
      if (!pluginModule.default || typeof pluginModule.default.activate !== 'function') throw new TypeError('invalid plugin entry')
      await pluginModule.default.activate(api)
      postToHost({ type: 'ready' })
    } catch {
      postToHost({ type: 'activation-error' })
    }
  } else if (data.type === 'settings-changed' && data.value && typeof data.value === 'object' && !Array.isArray(data.value)) {
    for (const listener of settingsListeners) callSafely('settings.onChange', listener, data.value)
  } else if (data.type === 'status-changed' && Array.isArray(data.value)) {
    for (const item of data.value) {
      for (const listener of statusListeners) callSafely('pet.onStatusChange', listener, item)
    }
  } else if (data.type === 'command-invoke' && typeof data.commandId === 'string' && ${PLUGIN_COMMAND_ID_PATTERN}.test(data.commandId)) {
    for (const listener of commandListeners) callSafely('commands.onInvoke', listener, data.commandId)
  } else if (data.type === 'theme-changed' && data.value && typeof data.value === 'object' && !Array.isArray(data.value)) {
    // 每個回呼拿到各自的凍結複本，一個插件回呼改動內容不會影響下一個。
    for (const listener of themeListeners) {
      callSafely('theme.onDidChange', listener, Object.freeze({ ...data.value, tokens: Object.freeze({ ...data.value.tokens }) }))
    }
  } else if (data.type === 'data-changed') {
    for (const listener of dataListeners.get(data.topic) ?? []) callSafely(data.topic + '.onChange', listener, undefined)
  } else if (data.type === 'locale-changed' && typeof data.value === 'string') {
    for (const listener of localeListeners) callSafely('locale.onDidChange', listener, data.value)
  } else if (data.type === 'ui-message') {
    for (const listener of uiListeners) callSafely('ui.onMessage', listener, data.value)
  } else if (data.type === 'ping' && Number.isSafeInteger(data.at)) {
    postToHost({ type: 'pong', at: data.at })
  } else if (data.type === 'rpc-result' && data.result && typeof data.result === 'object') {
    const result = data.result
    const id = result && typeof result.id === 'string' ? result.id : null
    const pendingRequest = id ? pending.get(id) : undefined
    if (pendingRequest) {
      pending.delete(id)
      if (result.ok === true) pendingRequest.resolve(result.value)
      else {
        const code = typeof result.error === 'string' ? result.error : 'invalid_request'
        const error = new Error(code)
        error.code = code
        pendingRequest.reject(error)
      }
    }
  } else if (data.type === 'deactivate' && pluginId !== null) {
    clearSchedules()
    uiListeners.clear()
    commandListeners.clear()
    themeListeners.clear()
    localeListeners.clear()
    dataListeners.clear()
    try {
      if (typeof pluginModule?.default?.deactivate === 'function') await pluginModule.default.deactivate()
    } catch {}
    scope.close()
  }
}
`

export const PLUGIN_HOST_WORKER_URL = 'data:text/javascript;charset=utf-8,' + encodeURIComponent(PLUGIN_HOST_WORKER_SOURCE)

// Electron 45+ routes data: worker scripts through webRequest; the host session admits only its own assets and this one worker.
export function isPluginHostRequestAllowed(url: string): boolean {
  return url.startsWith('agent-pets://plugin/') || url === PLUGIN_HOST_WORKER_URL
}

export const pluginHostAssets: PluginProtocolAssets = {
  'index.html': '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src agent-pets://plugin; worker-src data:; connect-src \'none\'; img-src agent-pets://plugin; style-src agent-pets://plugin; frame-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\'"></head><body><script type="module" src="agent-pets://plugin/_host/host.js"></script></body></html>',
  'host.js': String.raw`
const workerUrl = ${JSON.stringify(PLUGIN_HOST_WORKER_URL)}
const workers = new Map()
const terminateTimers = new Set()
let portAccepted = false
window.addEventListener('message', (event) => {
  if (portAccepted || event.source !== window || event.origin !== window.location.origin
    || event.data !== 'agent-pets-plugin-host-port' || !event.ports || !event.ports[0]) return
  portAccepted = true
  const port = event.ports[0]
  port.start()
  port.onmessage = ({ data }) => {
      if (!data || typeof data !== 'object') return
      if (data.type === 'start' && typeof data.pluginId === 'string' && typeof data.entry === 'string') {
        const pluginId = data.pluginId
        const token = data.token
        if (!${PLUGIN_ID_PATTERN}.test(pluginId)
          || typeof token !== 'string' || !/^[a-f0-9-]{36}$/.test(token) || workers.has(pluginId)) return
        try {
          const worker = new Worker(workerUrl, { type: 'module', name: pluginId })
          workers.set(pluginId, worker)
          // 同一插件重啟後舊 worker 還活著一小段時間，只有目前登記的那個能代表這個 id。
          const current = () => workers.get(pluginId) === worker
          const retire = () => {
            if (!current()) return
            workers.delete(pluginId)
            try { worker.terminate() } catch {}
            port.postMessage({ type: 'worker-crash', pluginId })
          }
          worker.onmessage = ({ data: message }) => {
            if (!message || typeof message !== 'object') return
            if (message.type === 'rpc') port.postMessage({ type: 'rpc', pluginId, token, request: message.request })
            else if (message.type === 'pong') { if (current()) port.postMessage({ type: 'pong', pluginId, at: message.at }) }
            else if (message.type === 'ready') { if (current()) port.postMessage({ type: 'worker-ready', pluginId }) }
            else if (message.type === 'activation-error') retire()
          }
          worker.onerror = (event) => {
            event.preventDefault()
            retire()
          }
          worker.onmessageerror = retire
          worker.postMessage({
            type: 'activate', pluginId, token, entry: data.entry,
            scheduleEnabled: data.scheduleEnabled,
            scheduleMinIntervalSec: data.scheduleMinIntervalSec,
            agentStatusEnabled: data.agentStatusEnabled,
            dataTopics: data.dataTopics,
          })
          port.postMessage({ type: 'worker-started', pluginId })
        } catch {
          port.postMessage({ type: 'worker-crash', pluginId })
        }
      } else if (data.type === 'ping' && Number.isSafeInteger(data.at)) {
        for (const worker of workers.values()) worker.postMessage({ type: 'ping', at: data.at })
      } else if (data.type === 'terminate' && typeof data.pluginId === 'string') {
        const worker = workers.get(data.pluginId)
        if (worker) {
          workers.delete(data.pluginId)
          worker.terminate()
        }
      } else if (data.type === 'stop' && typeof data.pluginId === 'string') {
        const worker = workers.get(data.pluginId)
        if (worker) {
          workers.delete(data.pluginId)
          worker.postMessage({ type: 'deactivate' })
          const terminateTimer = setTimeout(() => { terminateTimers.delete(terminateTimer); worker.terminate() }, 100)
          terminateTimers.add(terminateTimer)
        }
      } else if (data.type === 'rpc-result' && typeof data.pluginId === 'string') {
        workers.get(data.pluginId)?.postMessage({ type: 'rpc-result', result: data.result })
      } else if (data.type === 'invoke-command' && typeof data.pluginId === 'string' && workers.has(data.pluginId)
        && typeof data.commandId === 'string' && ${PLUGIN_COMMAND_ID_PATTERN}.test(data.commandId)) {
        workers.get(data.pluginId)?.postMessage({ type: 'command-invoke', commandId: data.commandId })
      } else if (data.type === 'ui-message' && typeof data.pluginId === 'string' && workers.has(data.pluginId)) {
        workers.get(data.pluginId)?.postMessage({ type: 'ui-message', value: data.value })
      } else if (data.type === 'settings-changed' && typeof data.pluginId === 'string'
        && data.value && typeof data.value === 'object' && !Array.isArray(data.value)) {
        workers.get(data.pluginId)?.postMessage({ type: 'settings-changed', value: data.value })
      } else if (data.type === 'status-changed' && typeof data.pluginId === 'string' && Array.isArray(data.value)) {
        workers.get(data.pluginId)?.postMessage({ type: 'status-changed', value: data.value })
      } else if (data.type === 'data-changed' && typeof data.pluginId === 'string') {
        workers.get(data.pluginId)?.postMessage({ type: 'data-changed', topic: data.topic })
      } else if (data.type === 'locale-changed' && typeof data.value === 'string') {
        for (const worker of workers.values()) worker.postMessage({ type: 'locale-changed', value: data.value })
      } else if (data.type === 'theme-changed' && data.value && typeof data.value === 'object' && !Array.isArray(data.value)) {
        for (const worker of workers.values()) worker.postMessage({ type: 'theme-changed', value: data.value })
      }
  }
})
`,
}
