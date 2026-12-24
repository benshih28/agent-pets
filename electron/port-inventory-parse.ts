import type { LocalPortBind } from '#shared/types/local-ports.ts'

export type SocketFamily = 'ipv4' | 'ipv6'

export interface SocketRecord {
  pid: number | null
  name: string | null
  address: string
  port: number
  /** 只有萬用位址 `*` 需要：lsof 的 `*:80` 同時代表 IPv4 與 IPv6，家族由 `t` 欄位提供。 */
  family?: SocketFamily
}

export interface WindowsProcessEntry {
  startedAt: number | null
  logonId: string | null
  name: string
  path: string | null
}

export interface WindowsProcessTable {
  self: string | null
  processes: Map<number, WindowsProcessEntry>
}

export interface ProcNetSocket {
  address: string
  port: number
  uid: number
  inode: number
}

export interface PsEntry {
  uid: number
  startedAt: number
  name: string | null
}

const MAX_NAME_CODE_POINTS = 64
const MAX_PATH_CODE_POINTS = 260
const MAX_PORT = 65535
const WILDCARD_ADDRESSES: ReadonlySet<string> = new Set(['*', '0.0.0.0', '::'])
const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/
const IPV4_MAPPED = /^::ffff:\d{1,3}(?:\.\d{1,3}){3}$/
const MONTH_INDEX: Readonly<Record<string, number>> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 }
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})(?:\s+(.+?))?\s*$/
const WINDOWS_SELF_LINE = /^self\s*(\d*)\s*$/
const WINDOWS_PROCESS_LINE = /^(\d+) (\d+|-) (\d+|-) (.+)$/
const PROC_NET_LOCAL = /^([0-9A-Fa-f]{8}|[0-9A-Fa-f]{32}):([0-9A-Fa-f]{4})$/
const PROC_NET_STATE = /^[0-9A-Fa-f]{2}$/
const PROC_NET_LISTEN_STATE = '0A'

function parseInteger(text: string): number | null {
  if (!/^\d+$/.test(text)) return null
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : null
}

function parsePort(text: string): number | null {
  const value = parseInteger(text)
  return value !== null && value <= MAX_PORT ? value : null
}

function splitEndpoint(endpoint: string): { address: string; port: number } | null {
  const index = endpoint.lastIndexOf(':')
  if (index < 1) return null
  const port = parsePort(endpoint.slice(index + 1))
  return port === null ? null : { address: endpoint.slice(0, index), port }
}

function lines(stdout: string): string[] {
  return stdout.split(/\r?\n/)
}

export function classifyAddress(address: string, family?: SocketFamily): { bind: LocalPortBind; family: SocketFamily } {
  const bare = address.trim().replace(/^\[(.*)\]$/, '$1').replace(/%.*$/, '').toLowerCase()
  const resolved: SocketFamily = bare === '*' ? family ?? 'ipv6' : IPV4_LITERAL.test(bare) || IPV4_MAPPED.test(bare) ? 'ipv4' : 'ipv6'
  if (WILDCARD_ADDRESSES.has(bare)) return { bind: 'all', family: resolved }
  const loopback = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare) || bare === '::1' || /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare)
  return { bind: loopback ? 'loopback' : 'other', family: resolved }
}

export function sanitizeProcessName(raw: string): string | null {
  const cleaned = raw.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim()
  const base = cleaned.slice(Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\')) + 1)
  const name = Array.from(base).slice(0, MAX_NAME_CODE_POINTS).join('').trim()
  return name === '' ? null : name
}

const LSOF_FAMILIES: Readonly<Record<string, SocketFamily>> = { IPv4: 'ipv4', IPv6: 'ipv6' }

// 只接受絕對路徑：ps 與 Windows 在拿不到完整路徑時只回名稱，那種值不能當成「路徑」顯示。
export function sanitizeExecutablePath(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim()
  if (!/^(?:\/|[A-Za-z]:\\)/.test(cleaned)) return null
  return Array.from(cleaned).slice(0, MAX_PATH_CODE_POINTS).join('')
}

// lsof 在 C 語系把非 ASCII 位元組印成 \xNN；截斷可能切在一個字的中間。
const LSOF_ESCAPES = /(?:\\x[0-9a-f]{2})+/g
const decodeLsofEscapes = (escaped: string): string => Buffer.from(escaped.replaceAll('\\x', ''), 'hex').toString('utf8').replace(/\ufffd+$/, '')

export function parseLsof(stdout: string): SocketRecord[] {
  const records: SocketRecord[] = []
  let pid: number | null = null
  let name: string | null = null
  let current: SocketRecord | null = null
  let pendingFamily: SocketFamily | undefined
  for (const line of lines(stdout)) {
    if (line === '') continue
    const value = line.slice(1)
    switch (line[0]) {
      case 'p': {
        pid = parseInteger(value)
        if (pid === null) throw new Error('invalid lsof pid line')
        name = null
        current = null
        pendingFamily = undefined
        break
      }
      case 'c':
        name = value.replace(LSOF_ESCAPES, decodeLsofEscapes)
        break
      case 'f':
        current = null
        pendingFamily = undefined
        break
      case 't': {
        const family = Object.hasOwn(LSOF_FAMILIES, value) ? LSOF_FAMILIES[value] : undefined
        if (current) current.family = family
        else pendingFamily = family
        break
      }
      case 'n': {
        const endpoint = pid === null ? null : splitEndpoint(value)
        if (!endpoint) throw new Error('invalid lsof name line')
        current = { pid, name, ...endpoint, ...(pendingFamily ? { family: pendingFamily } : {}) }
        records.push(current)
        break
      }
      default:
        throw new Error('unknown lsof field')
    }
  }
  if (records.some(record => record.address === '*' && record.family === undefined)) throw new Error('missing lsof socket family')
  return records
}

export function parseWindowsNetstat(stdout: string): SocketRecord[] {
  const records: SocketRecord[] = []
  for (const line of lines(stdout)) {
    const tokens = line.trim().split(/\s+/)
    if (tokens[0] !== 'TCP') continue
    const complete = tokens.length >= 5
    const local = complete ? splitEndpoint(tokens[1]!) : null
    const foreign = complete ? splitEndpoint(tokens[2]!) : null
    const pid = complete ? parseInteger(tokens.at(-1)!) : null
    if (!local || !foreign || pid === null) throw new Error('invalid netstat line')
    if (foreign.port === 0) records.push({ pid, name: null, ...local })
  }
  return records
}

export function parseWindowsProcesses(stdout: string): WindowsProcessTable {
  const processes = new Map<number, WindowsProcessEntry>()
  let self: string | null = null
  let selfSeen = false
  for (const line of lines(stdout)) {
    const selfMatch = WINDOWS_SELF_LINE.exec(line)
    if (selfMatch) {
      if (!selfSeen) {
        selfSeen = true
        self = selfMatch[1] === '' ? null : selfMatch[1]!
      }
      continue
    }
    const match = WINDOWS_PROCESS_LINE.exec(line)
    if (!match) continue
    const pid = parseInteger(match[1]!)
    if (pid === null) continue
    const startedAt = match[2] === '-' ? null : parseInteger(match[2]!)
    const [name = '', path = ''] = match[4]!.split('\t')
    processes.set(pid, { startedAt, logonId: match[3] === '-' ? null : match[3]!, name, path: path === '' ? null : path })
  }
  return { self, processes }
}

export function parsePsProcesses(stdout: string): Map<number, PsEntry> {
  const result = new Map<number, PsEntry>()
  for (const line of lines(stdout)) {
    const match = PS_LINE.exec(line)
    if (!match) continue
    const month = MONTH_INDEX[match[3]!]
    if (month === undefined) continue
    const startedAt = Date.UTC(Number(match[8]), month, Number(match[4]), Number(match[5]), Number(match[6]), Number(match[7]))
    if (Number.isNaN(startedAt)) continue
    result.set(Number(match[1]), { uid: Number(match[2]), startedAt, name: match[9] ?? null })
  }
  return result
}

function wordBytes(hex: string): number[] {
  const bytes: number[] = []
  for (let index = 0; index < hex.length; index += 8) {
    for (let offset = 6; offset >= 0; offset -= 2) bytes.push(parseInt(hex.slice(index + offset, index + offset + 2), 16))
  }
  return bytes
}

function formatProcNetAddress(hex: string): string {
  const bytes = wordBytes(hex)
  if (bytes.length === 4) return bytes.join('.')
  const leadingZeros = bytes.slice(0, 10).every(byte => byte === 0)
  if (leadingZeros && bytes[10] === 0xff && bytes[11] === 0xff) return `::ffff:${bytes.slice(12).join('.')}`
  if (leadingZeros && bytes.slice(10, 15).every(byte => byte === 0)) {
    if (bytes[15] === 0) return '::'
    if (bytes[15] === 1) return '::1'
  }
  const groups: string[] = []
  for (let index = 0; index < 16; index += 2) groups.push(((bytes[index]! << 8) | bytes[index + 1]!).toString(16))
  return groups.join(':')
}

export function parseProcNetTcp(text: string): ProcNetSocket[] {
  const sockets: ProcNetSocket[] = []
  let firstLine = true
  for (const line of lines(text)) {
    const tokens = line.trim().split(/\s+/)
    if (tokens[0] === '') continue
    const isFirst = firstLine
    firstLine = false
    if (isFirst && tokens[0] === 'sl') continue
    const local = tokens.length >= 10 ? PROC_NET_LOCAL.exec(tokens[1]!) : null
    const state = tokens[3]
    const uid = parseInteger(tokens[7] ?? '')
    const inode = parseInteger(tokens[9] ?? '')
    if (!local || state === undefined || !PROC_NET_STATE.test(state) || uid === null || inode === null) throw new Error('invalid proc net line')
    if (state.toUpperCase() === PROC_NET_LISTEN_STATE) {
      sockets.push({ address: formatProcNetAddress(local[1]!), port: parseInt(local[2]!, 16), uid, inode })
    }
  }
  return sockets
}

// 欄位 22 starttime：開機後的 clock tick；comm 可含空白與括號，所以從最後一個 ")" 往後數（其後第一個欄位是第 3 欄 state）。
export function parseProcStatStartTicks(text: string): number | null {
  const close = text.lastIndexOf(')')
  if (close < 0) return null
  const fields = text.slice(close + 1).trim().split(/\s+/)
  return parseInteger(fields[19] ?? '')
}

export function parseProcBootTime(text: string): number | null {
  for (const line of lines(text)) {
    const match = /^btime\s+(\d+)\s*$/.exec(line)
    if (match) return parseInteger(match[1]!)
  }
  return null
}

// Linux 的 USER_HZ 是核心 ABI 常數 100（除了 Alpha），所以一個 tick 是 10 ms。
export const PROC_CLOCK_TICK_MS = 10

export function procStartedAtMs(bootTimeSeconds: number, startTicks: number): number {
  return bootTimeSeconds * 1000 + startTicks * PROC_CLOCK_TICK_MS
}
