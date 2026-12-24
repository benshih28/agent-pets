#!/usr/bin/env node

import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const PET_URL = 'http://127.0.0.1:17373/v1/events'
const PERMISSION_URL = 'http://127.0.0.1:17374/v1/permission'
const DEPLOY_DIR = path.join(os.homedir(), '.desktop-pet')
const EVENT_TOKEN_PATH = path.join(DEPLOY_DIR, 'event-token')
const PERMISSION_TOKEN_PATH = path.join(DEPLOY_DIR, 'permission-token')
const RESPOND_OPT_IN_PATH = path.join(DEPLOY_DIR, 'claude-permission-respond')
const POLL_INTERVAL_MS = 450
const MIN_WAIT_SECONDS = 15
const MAX_WAIT_SECONDS = 120
// 與 src/types/id-patterns.ts 的 OPAQUE_ID_128_PATTERN 相同（hook 由 Node 直接執行，不能匯入 TS）。
const IDENTIFIER_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
// 請求一旦交給作業系統，app 晚點才讀也收得到，所以長時限只涵蓋送出；機器很忙時這段可能近 1 秒。
const SEND_DEADLINE_MS = 1500
const STATUS_ANSWER_GRACE_MS = 250
const PERMISSION_ANSWER_DEADLINE_MS = 1000
const MAX_ANSWER_BYTES = 16 * 1024
const STARTUP_RETRY_INTERVAL_MS = 100
const STARTUP_WAIT_MS = 5000
// 比這更舊的啟動標記視為當機留下的，不重試。
const STARTUP_MARKER_MAX_AGE_MS = 20_000
// 必須從權限等待時間扣掉，讓整個 hook 的最壞耗時不超過上限。
const PERMISSION_STARTUP_WAIT_MS = 5000
// Fixed text: the reason Claude sees must never echo request content back.
const DENY_MESSAGE = 'Denied in Agent Pets. (已在 Agent Pets 拒絕)'

const validSources = ['codex', 'codex-desktop', 'claude', 'claude-desktop']
let source = validSources.includes(process.argv[2]) ? process.argv[2] : 'codex'

// Claude Code CLI and Desktop share ~/.claude/settings.json, so the invoked arg is always
// 'claude'; the real source comes from CLAUDE_CODE_ENTRYPOINT.
if (source === 'claude' && process.env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop') {
  source = 'claude-desktop'
}


// Only these few env values are read; never an env dump, pid, tty or path. Flags are sent as `true` only.
function shortEnv(name, pattern) {
  const value = process.env[name]
  return typeof value === 'string' && pattern.test(value) ? value : undefined
}

function hostHints() {
  const hints = {
    termProgram: shortEnv('TERM_PROGRAM', /^[A-Za-z0-9._-]{1,32}$/),
    bundleId: process.platform === 'darwin' ? shortEnv('__CFBundleIdentifier', /^[A-Za-z0-9.-]{3,128}$/) : undefined,
    entrypoint: shortEnv('CLAUDE_CODE_ENTRYPOINT', /^[a-z0-9_-]{1,32}$/),
    windowsTerminal: process.env.WT_SESSION ? true : undefined,
    vscode: process.env.VSCODE_INJECTION || process.env.VSCODE_GIT_IPC_HANDLE ? true : undefined,
    cursor: process.env.CURSOR_TRACE_ID ? true : undefined,
  }
  const present = Object.fromEntries(Object.entries(hints).filter(([, value]) => value !== undefined))
  return Object.keys(present).length > 0 ? present : undefined
}

// 壓縮後也會觸發 SessionStart，可能正在回合中，也可能晚於 PostCompact；它不代表狀態改變。
function mapSessionStart(payload) {
  return payload?.source === 'compact' ? null : 'idle'
}

function mapCodexEvent(eventName, payload) {
  switch (eventName) {
    case 'SessionStart':
      return mapSessionStart(payload)
    case 'UserPromptSubmit':
      return 'thinking'
    case 'PreToolUse':
      return 'tool-running'
    case 'PermissionRequest':
      return 'waiting-permission'
    case 'PostToolUse':
      return 'thinking'
    case 'Stop':
      return 'success'
    case 'SessionEnd':
      return 'offline'
    default:
      return null
  }
}

// <CODEX_HOME>/memories_v2 的背景執行緒不是使用者對話，也不送 Stop／SessionEnd，寵物會卡在 thinking。
const CODEX_INTERNAL_DIR = /^memories(?:_v\d+)?$/i

function isCodexInternalThread(cwd) {
  if (typeof cwd !== 'string' || !cwd) return false
  const codexHome = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'))
  // Windows 的 Codex 可能回報 `\\?\C:\...` 形式的路徑。
  const relative = path.relative(codexHome, path.resolve(cwd.replace(/^\\\\\?\\/, '')))
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false
  return CODEX_INTERNAL_DIR.test(relative.split(/[\\/]/)[0])
}

// null 代表有文件記載但不影響寵物狀態。
const CLAUDE_NOTIFICATION_STATES = Object.freeze({
  permission_prompt: 'waiting-permission',
  idle_prompt: 'waiting-input',
  elicitation_dialog: 'waiting-input',
  elicitation_url_dialog: 'waiting-input',
  agent_needs_input: 'waiting-input',
  elicitation_complete: 'thinking',
  elicitation_response: 'thinking',
  auth_success: null,
  auth_storage_failure: null,
  agent_completed: null,
  quota_auto_resume_fired: null,
  quota_auto_resume_stale: null,
  quota_auto_resume_disabled: null,
  plugin_notification: null,
})

function mapClaudeEvent(eventName, payload) {
  switch (eventName) {
    case 'SessionStart':
      return mapSessionStart(payload)
    case 'UserPromptSubmit':
      return 'thinking'
    case 'PreToolUse':
      return 'tool-running'
    case 'PermissionRequest':
      return 'waiting-permission'
    case 'PreCompact':
      return 'thinking'
    // 手動 /compact 結束後回到提示字元且不會觸發 Stop；自動壓縮發生在回合中，回合會繼續。
    case 'PostCompact':
      return payload?.trigger === 'manual' ? 'idle' : 'thinking'
    case 'Notification': {
      const type = payload?.notification_type
      // hasOwn：避免 'constructor' 之類的字串命中 Object 原型。
      if (typeof type === 'string' && Object.hasOwn(CLAUDE_NOTIFICATION_STATES, type)) return CLAUDE_NOTIFICATION_STATES[type]
      // 舊版 Claude Code 沒有 notification_type，只有人類可讀的 `message`，比對內容。
      const message = String(payload?.message || '').toLowerCase()
      if (message.includes('permission')) return 'waiting-permission'
      if (message.includes('waiting') || message.includes('idle')) return 'waiting-input'
      return null
    }
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return 'thinking'
    case 'Stop':
      return 'success'
    case 'StopFailure':
      return 'error'
    case 'SessionEnd':
      return 'offline'
    default:
      return null
  }
}

function readStdin() {
  return new Promise((resolve) => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => {
      data += chunk
    })
    process.stdin.on('end', () => {
      resolve(data)
    })
  })
}

// Every failure path below returns silently: printing nothing makes Claude Code fall back to its own prompt.
function readSmallFile(filePath, maxBytes) {
  try {
    const stat = fs.lstatSync(filePath)
    if (!stat.isFile() || stat.size > maxBytes) return null
    return fs.readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

function readRespondOptIn() {
  const raw = readSmallFile(RESPOND_OPT_IN_PATH, 256)
  if (raw === null) return null
  try {
    const value = JSON.parse(raw)
    if (value?.enabled !== true || typeof value.waitSeconds !== 'number' || !Number.isFinite(value.waitSeconds)) return null
    return Math.min(MAX_WAIT_SECONDS, Math.max(MIN_WAIT_SECONDS, Math.round(value.waitSeconds)))
  } catch {
    return null
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

function toIdentifier(prefix, value) {
  const text = `${prefix}${String(value ?? '')}`
  if (IDENTIFIER_PATTERN.test(text)) return text
  return `${prefix}${createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 48)}`
}

// Claude sends no tool_use_id with PermissionRequest; the ID is recomputed from content on PostToolUse.
function claudePermissionIds(payload) {
  const sessionId = String(payload?.session_id ?? '')
  const permissionId = createHash('sha256')
    .update([sessionId, String(payload?.prompt_id ?? ''), String(payload?.tool_name ?? ''), canonicalJson(payload?.tool_input ?? null)].join('\0'))
    .digest('hex')
    .slice(0, 32)
  return {
    instanceId: toIdentifier('claude-', sessionId),
    sessionId: toIdentifier('', sessionId || 'unknown'),
    permissionId,
  }
}

const DETAIL_KEYS = ['command', 'file_path', 'notebook_path', 'url', 'pattern', 'query']

// `description` is the model's own summary, not what will run, so it is never shown.
function permissionDetail(toolInput) {
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return undefined
  for (const key of DETAIL_KEYS) {
    if (typeof toolInput[key] === 'string' && toolInput[key].trim()) return toolInput[key].slice(0, 1000)
  }
  const { description: _description, ...rest } = toolInput
  if (Object.keys(rest).length === 0) return undefined
  return canonicalJson(rest).slice(0, 1000)
}

function editedFilePath(toolInput) {
  const value = toolInput?.file_path ?? toolInput?.notebook_path
  return typeof value === 'string' && value.length <= 4096 ? value : undefined
}

function agentScope(payload) {
  return typeof payload?.agent_id === 'string' && payload.agent_id ? toIdentifier('', payload.agent_id) : 'main'
}

// Codex 送 turn_id，Claude Code 送 prompt_id。
function turnIdentifier(payload) {
  const value = payload?.turn_id ?? payload?.prompt_id
  return typeof value === 'string' && IDENTIFIER_PATTERN.test(value) ? value : undefined
}

// 用 node:http 而不是 fetch：fetch 第一次呼叫的初始化在忙碌的機器上就可能吃掉好幾百毫秒。
function postLocal(url, headers, payload, { answerMs, readAnswer }) {
  const body = JSON.stringify(payload)
  return new Promise((resolve) => {
    let timer = null
    let settled = false
    let status = 0
    let refused = false
    const chunks = []
    let size = 0
    const request = http.request(url, {
      method: 'POST',
      agent: false,
      headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (response) => {
      status = response.statusCode ?? 0
      const keep = readAnswer && (status === 200 || status === 201)
      response.on('error', () => done(false))
      response.once('end', () => done(keep))
      if (!keep) {
        response.resume()
        return
      }
      response.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_ANSWER_BYTES) {
          done(false)
          return
        }
        chunks.push(chunk)
      })
    })
    function done(parse) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      request.destroy()
      let data = null
      if (parse) {
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { data = null }
      }
      resolve({ status, data, refused })
    }
    // 用 on 而不是 once：銷毀還沒回應的請求可能再發出一次 error。
    request.on('error', (error) => {
      if (!settled && error?.code === 'ECONNREFUSED') refused = true
      done(false)
    })
    request.once('finish', () => {
      if (settled) return
      clearTimeout(timer)
      timer = setTimeout(() => done(false), answerMs)
    })
    timer = setTimeout(() => done(false), SEND_DEADLINE_MS)
    request.end(body)
  })
}

async function permissionPost(token, route, body) {
  const { status, data, refused } = await postLocal(`${PERMISSION_URL}/${route}`, { 'x-agent-pets-permission-token': token }, body, {
    answerMs: PERMISSION_ANSWER_DEADLINE_MS,
    readAnswer: true,
  })
  return { status, data, refused }
}

function readPermissionToken() {
  const token = (readSmallFile(PERMISSION_TOKEN_PATH, 256) ?? '').trim()
  return /^[a-f0-9]{64}$/i.test(token) ? token : null
}

function writeStdout(text) {
  return new Promise(resolve => process.stdout.write(text, () => resolve()))
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// 連線被拒代表請求完全沒送出，重試不會重複建立請求；其他結果（逾時、4xx/5xx、409）都不重試。
async function createPermissionRequest(payload, waitSeconds) {
  const token = readPermissionToken()
  if (!token) return null
  const ids = claudePermissionIds(payload)
  const toolName = typeof payload?.tool_name === 'string' && payload.tool_name ? payload.tool_name : 'unknown'
  // Unique to this invocation, so an identical parallel request (409 here) can never consume the same click.
  const nonce = randomBytes(16).toString('hex')
  const lookup = { source, instanceId: ids.instanceId, permissionId: ids.permissionId, nonce }
  const startedAt = Date.now()
  for (let attempt = 0; ; attempt += 1) {
    // Claude 的 hook 時限 135 秒，最壞情況 129.5 秒（waitSeconds = 120）；重試已花的秒數從 ttl 扣掉，總和不變。
    // 第一次嘗試不扣：建立 body 的幾毫秒進位成 1 秒，ttl 就不等於使用者設定的秒數。
    const spentSeconds = attempt === 0 ? 0 : Math.ceil((Date.now() - startedAt) / 1000)
    const ttlSeconds = Math.max(MIN_WAIT_SECONDS, waitSeconds - spentSeconds)
    const body = {
      ...lookup,
      sessionId: ids.sessionId,
      scope: agentScope(payload),
      project: typeof payload?.cwd === 'string' ? payload.cwd : undefined,
      permission: toolName.slice(0, 80),
      detail: permissionDetail(payload?.tool_input),
      filePath: editedFilePath(payload?.tool_input),
      ttlSeconds,
    }
    const created = await permissionPost(token, 'request', body)
    if (created.status === 200 || created.status === 201) return { token, lookup, ttlSeconds }
    if (!created.refused || Date.now() - startedAt + STARTUP_RETRY_INTERVAL_MS > PERMISSION_STARTUP_WAIT_MS || !appIsStarting()) return null
    await sleep(STARTUP_RETRY_INTERVAL_MS)
  }
}

async function pollPermissionDecision({ token, lookup, ttlSeconds }) {
  // The grace covers the final poll so a click just before the broker's ttl expiry is still picked up.
  const deadline = Date.now() + ttlSeconds * 1000 + 2000
  while (Date.now() < deadline) {
    const polled = await permissionPost(token, 'decision', lookup)
    if (polled.status === 204) {
      await sleep(POLL_INTERVAL_MS)
      continue
    }
    if (polled.status !== 200) return
    const decision = polled.data?.decision
    const decisionId = polled.data?.decisionId
    if ((decision !== 'allow_once' && decision !== 'deny') || typeof decisionId !== 'string') return
    const output = decision === 'allow_once'
      ? { behavior: 'allow' }
      : { behavior: 'deny', message: DENY_MESSAGE }
    await writeStdout(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: output } }))
    await permissionPost(token, 'result', { ...lookup, decisionId, result: 'delivered' })
    return
  }
}

async function resolveClaudePermissions(eventName, payload) {
  const token = readPermissionToken()
  if (!token) return
  const ids = claudePermissionIds(payload)
  if (eventName === 'PostToolUse' || eventName === 'PostToolUseFailure') {
    await permissionPost(token, 'resolved', { source, instanceId: ids.instanceId, permissionId: ids.permissionId })
    return
  }
  // A new tool call (PreToolUse fires before its own PermissionRequest) or the main turn ending
  // means earlier prompts of that agent were answered in the terminal.
  if (eventName === 'PreToolUse' || eventName === 'Stop') {
    // A background task may still be waiting for an answer after the main turn stops.
    if (eventName === 'Stop' && Array.isArray(payload?.background_tasks) && payload.background_tasks.length > 0) return
    await permissionPost(token, 'resolved-session', { source, instanceId: ids.instanceId, scope: agentScope(payload) })
    return
  }
  await permissionPost(token, 'resolved-session', { source, instanceId: ids.instanceId })
}

function appIsStarting() {
  try {
    const marker = path.join(DEPLOY_DIR, `event-port-${new URL(PET_URL).port}.starting`)
    const stat = fs.lstatSync(marker)
    const age = Date.now() - stat.mtimeMs
    return stat.isFile() && age > -1000 && age < STARTUP_MARKER_MAX_AGE_MS
  } catch {
    return false
  }
}

// 同一個 hook 依序重試，同一個 session 的事件順序不會亂。
async function postStatus(eventToken, event) {
  const startedAt = Date.now()
  for (;;) {
    const { refused } = await postLocal(PET_URL, { 'x-agent-pets-token': eventToken }, event, {
      answerMs: STATUS_ANSWER_GRACE_MS,
      readAnswer: false,
    })
    if (!refused || Date.now() - startedAt + STARTUP_RETRY_INTERVAL_MS > STARTUP_WAIT_MS || !appIsStarting()) return
    await sleep(STARTUP_RETRY_INTERVAL_MS)
  }
}

const RESOLVING_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'UserPromptSubmit', 'SessionEnd'])

async function main() {
  const eventToken = (readSmallFile(EVENT_TOKEN_PATH, 256) ?? '').trim()
  if (!/^[a-f0-9]{64}$/i.test(eventToken)) process.exit(0)

  const raw = await readStdin()
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    process.exit(0)
  }

  const eventName = payload?.event || payload?.hook_event_name || ''
  let state = null

  if (source.startsWith('codex')) {
    if (isCodexInternalThread(payload?.cwd)) process.exit(0)
    state = mapCodexEvent(eventName, payload)
  } else if (source.startsWith('claude')) {
    state = mapClaudeEvent(eventName, payload)
  }

  if (!state) {
    process.exit(0)
  }

  const sessionId = payload?.session_id || payload?.sessionId || 'unknown'
  const project = payload?.cwd || payload?.project || undefined
  const toolName = payload?.tool_name || payload?.toolName || undefined

  const event = {
    source,
    sessionId,
    project,
    state,
    originalEvent: eventName,
    timestamp: Date.now(),
    toolName,
    host: hostHints(),
    subagent: agentScope(payload) !== 'main' || undefined,
    turnId: turnIdentifier(payload),
  }

  const isClaude = source.startsWith('claude')
  const waitSeconds = isClaude && (eventName === 'PermissionRequest' || RESOLVING_EVENTS.has(eventName))
    ? readRespondOptIn()
    : null
  // The pet request is created before the status event, so the app already knows this prompt
  // can be answered from the pet when the event arrives (no "go back to the terminal" notice).
  const pending = waitSeconds !== null && eventName === 'PermissionRequest'
    ? await createPermissionRequest(payload, waitSeconds)
    : null
  const permissionWork = waitSeconds === null
    ? null
    : eventName === 'PermissionRequest'
      ? (pending ? pollPermissionDecision(pending) : null)
      : resolveClaudePermissions(eventName, payload)

  await postStatus(eventToken, event)
  if (permissionWork) await permissionWork
}

main()
