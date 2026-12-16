import { execFile } from 'node:child_process'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import {
  localPortProcessInfo,
  type LocalPortBind,
  type LocalPortPlatformSupport,
  type PortInventoryEntry,
  type PortInventorySnapshot,
} from '../src/types/local-ports.ts'
import {
  classifyAddress,
  parseLsof,
  parseProcBootTime,
  parseProcStatStartTicks,
  parsePsProcesses,
  parseProcNetTcp,
  parseWindowsNetstat,
  parseWindowsProcesses,
  procStartedAtMs,
  sanitizeExecutablePath,
  sanitizeProcessName,
  type SocketRecord,
} from './port-inventory-parse.ts'

const TOOL_TIMEOUT_MS = 10_000
const MAX_BUFFER_BYTES = 8 * 1024 * 1024
const MAX_ENTRIES = 512
export const PORT_INVENTORY_CACHE_TTL_MS = 5000
const DEFAULT_WINDOWS_ROOT = 'C:\\Windows'
const WINDOWS_ROOT_PATTERN = /^[A-Za-z]:\\[^"<>|?*\r\n]+$/
const POSIX_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C', LANG: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }
const WINDOWS_PROCESS_SCRIPT = [
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  '$m = @{}; Get-CimInstance -ClassName Win32_SessionProcess | ForEach-Object { $m[[int]$_.Dependent.Handle] = $_.Antecedent.LogonId }',
  "'self {0}' -f $m[$PID]",
  "Get-CimInstance -ClassName Win32_Process -Property ProcessId,CreationDate,Name,ExecutablePath | ForEach-Object { \"{0} {1} {2} {3}`t{4}\" -f $_.ProcessId, $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { '-' }), $(if ($m.ContainsKey([int]$_.ProcessId)) { $m[[int]$_.ProcessId] } else { '-' }), $_.Name, $_.ExecutablePath }",
].join('\n')
const LSOF_PATH = '/usr/sbin/lsof'
const PS_ARGS = ['-A', '-o', 'pid=,uid=,lstart=,comm='] as const
// comm 是執行緒名稱，程序可自行改寫（Node 會改成 MainThread）；exe 由核心維護，執行檔被刪除時附加此後綴。
const DELETED_EXE_SUFFIX = / \(deleted\)$/
const PS_ENV: NodeJS.ProcessEnv = { ...POSIX_ENV, TZ: 'UTC0' }
const SOCKET_LINK = /^socket:\[(\d+)\]$/
const BIND_RANK: Readonly<Record<LocalPortBind, number>> = { loopback: 0, other: 1, all: 2 }

type SupportedPlatform = 'darwin' | 'linux' | 'win32'

export class PortInventoryUnavailableError extends Error {
  readonly code: 'port_inventory_unavailable'

  constructor() {
    super('Local port inventory is unavailable')
    this.name = 'PortInventoryUnavailableError'
    this.code = 'port_inventory_unavailable'
  }
}

export interface PortInventoryRunner {
  (file: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }): Promise<{ stdout: string; exitCode: number }>
}

export interface PortInventoryProcFs {
  readFile(target: string): Promise<string>
  readdir(target: string): Promise<string[]>
  readlink(target: string): Promise<string>
}

export interface PortInventoryDependencies {
  platform?: NodeJS.Platform
  runner?: PortInventoryRunner
  now?: () => number
  currentUid?: number | null
  currentPid?: number
  systemRoot?: string
  fileExists?: (target: string) => boolean
  procFs?: PortInventoryProcFs
}

interface ProcessInfo {
  owned: boolean
  name: string | null
  startedAt: number | null
  path: string | null
}

interface CapturedSocket extends SocketRecord {
  ownedHint: boolean | null
}

interface CaptureResult {
  sockets: CapturedSocket[]
  processes: Map<number, ProcessInfo>
}

interface CaptureContext {
  run: PortInventoryRunner
  currentUid: number | null
  systemRoot: string | undefined
  fileExists: (target: string) => boolean
  procFs: PortInventoryProcFs
}

type Capture = (context: CaptureContext) => Promise<CaptureResult>

const DEFAULT_PROC_FS: PortInventoryProcFs = {
  readFile: target => fsPromises.readFile(target, 'utf8'),
  readdir: target => fsPromises.readdir(target),
  readlink: target => fsPromises.readlink(target),
}

export const defaultPortInventoryRunner: PortInventoryRunner = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { shell: false, windowsHide: true, timeout: TOOL_TIMEOUT_MS, maxBuffer: MAX_BUFFER_BYTES, encoding: 'utf8', env: options.env },
      (error, stdout) => {
        if (!error) {
          resolve({ stdout, exitCode: 0 })
          return
        }
        const code = (error as NodeJS.ErrnoException).code
        if (typeof code === 'number' && !error.killed) resolve({ stdout, exitCode: code })
        else reject(error)
      },
    )
  })

function unavailable(): PortInventoryUnavailableError {
  return new PortInventoryUnavailableError()
}

async function runTool(context: CaptureContext, file: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<{ stdout: string; exitCode: number }> {
  try {
    return await context.run(file, args, env ? { env } : {})
  } catch {
    throw unavailable()
  }
}

async function runRequired(context: CaptureContext, file: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const result = await runTool(context, file, args, env)
  if (result.exitCode !== 0) throw unavailable()
  return result.stdout
}

async function runOptional(context: CaptureContext, file: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    return await runRequired(context, file, args, env)
  } catch {
    return null
  }
}

function strictParse<T>(parse: (stdout: string) => T, stdout: string): T {
  try {
    return parse(stdout)
  } catch {
    throw unavailable()
  }
}

function posixProcesses(psStdout: string | null, currentUid: number | null): Map<number, ProcessInfo> {
  const processes = new Map<number, ProcessInfo>()
  if (psStdout === null || currentUid === null) return processes
  for (const [pid, entry] of parsePsProcesses(psStdout)) {
    processes.set(pid, { owned: entry.uid === currentUid, name: entry.name, startedAt: entry.startedAt, path: entry.name })
  }
  return processes
}

async function captureDarwin(context: CaptureContext): Promise<CaptureResult> {
  const [lsof, ps] = await Promise.all([
    runTool(context, LSOF_PATH, ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcnt'], POSIX_ENV),
    runOptional(context, '/bin/ps', PS_ARGS, PS_ENV),
  ])
  // lsof 在沒有任何監聽 socket 時以 1 結束，輸出為空，仍交給嚴格解析。
  if (lsof.exitCode !== 0 && lsof.exitCode !== 1) throw unavailable()
  const sockets = strictParse(parseLsof, lsof.stdout).map((socket): CapturedSocket => ({ ...socket, ownedHint: null }))
  return { sockets, processes: posixProcesses(ps, context.currentUid) }
}

async function readOptional(read: () => Promise<string>): Promise<string | null> {
  try {
    return await read()
  } catch {
    return null
  }
}

async function socketInodePids(procFs: PortInventoryProcFs, inodes: ReadonlySet<number>): Promise<Map<number, Set<number>>> {
  const owners = new Map<number, Set<number>>()
  const names = await procFs.readdir('/proc').catch(() => [] as string[])
  await Promise.all(names.filter(name => /^\d+$/.test(name)).map(async name => {
    const pid = Number(name)
    const fds = await procFs.readdir(`/proc/${name}/fd`).catch(() => [] as string[])
    await Promise.all(fds.map(async fd => {
      const link = await readOptional(() => procFs.readlink(`/proc/${name}/fd/${fd}`))
      const inode = link === null ? null : SOCKET_LINK.exec(link)?.[1]
      if (inode === null || inode === undefined || !inodes.has(Number(inode))) return
      const holders = owners.get(Number(inode)) ?? new Set<number>()
      holders.add(pid)
      owners.set(Number(inode), holders)
    }))
  }))
  return owners
}

async function captureLinux(context: CaptureContext): Promise<CaptureResult> {
  const tcp = await context.procFs.readFile('/proc/net/tcp').catch(() => {
    throw unavailable()
  })
  const tcp6 = await readOptional(() => context.procFs.readFile('/proc/net/tcp6'))
  const listening = [...strictParse(parseProcNetTcp, tcp), ...(tcp6 === null ? [] : strictParse(parseProcNetTcp, tcp6))]
  const mine = listening.filter(socket => context.currentUid !== null && socket.uid === context.currentUid)
  const owners = mine.length === 0 ? new Map<number, Set<number>>() : await socketInodePids(context.procFs, new Set(mine.map(socket => socket.inode)))
  const pids = new Set<number>()
  for (const socket of mine) for (const pid of owners.get(socket.inode) ?? []) pids.add(pid)
  const bootTime = pids.size === 0 ? null : parseProcBootTime(await readOptional(() => context.procFs.readFile('/proc/stat')) ?? '')
  const processes = new Map<number, ProcessInfo>()
  await Promise.all(Array.from(pids).map(async pid => {
    const exe = await readOptional(() => context.procFs.readlink(`/proc/${pid}/exe`))
    const ticks = bootTime === null ? null : parseProcStatStartTicks(await readOptional(() => context.procFs.readFile(`/proc/${pid}/stat`)) ?? '')
    const path = exe === null ? null : exe.replace(DELETED_EXE_SUFFIX, '')
    processes.set(pid, { owned: true, name: path, startedAt: bootTime === null || ticks === null ? null : procStartedAtMs(bootTime, ticks), path })
  }))
  const sockets: CapturedSocket[] = []
  for (const socket of listening) {
    const holders = socket.uid === context.currentUid ? Array.from(owners.get(socket.inode) ?? []).sort((a, b) => a - b) : []
    if (holders.length === 0) sockets.push({ pid: null, name: null, address: socket.address, port: socket.port, ownedHint: false })
    for (const pid of holders) sockets.push({ pid, name: null, address: socket.address, port: socket.port, ownedHint: true })
  }
  return { sockets, processes }
}

export function windowsRoot(systemRoot: string | undefined): string {
  return systemRoot !== undefined && WINDOWS_ROOT_PATTERN.test(systemRoot) ? systemRoot : DEFAULT_WINDOWS_ROOT
}

async function captureWin32(context: CaptureContext): Promise<CaptureResult> {
  const root = windowsRoot(context.systemRoot)
  const [netstat, powershell] = await Promise.all([
    runRequired(context, `${root}\\System32\\netstat.exe`, ['-ano']),
    runOptional(context, `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', WINDOWS_PROCESS_SCRIPT]),
  ])
  const table = powershell === null ? null : parseWindowsProcesses(powershell)
  const processes = new Map<number, ProcessInfo>()
  for (const [pid, entry] of table?.processes ?? []) {
    processes.set(pid, { owned: table?.self != null && entry.logonId === table.self, name: entry.name, startedAt: entry.startedAt, path: entry.path })
  }
  const sockets = strictParse(parseWindowsNetstat, netstat).map((socket): CapturedSocket => ({ ...socket, ownedHint: null }))
  return { sockets, processes }
}

const CAPTURES: Readonly<Record<SupportedPlatform, Capture>> = {
  darwin: captureDarwin,
  linux: captureLinux,
  win32: captureWin32,
}

const PLATFORM_SUPPORT: Readonly<Record<SupportedPlatform, LocalPortPlatformSupport>> = {
  darwin: 'stable',
  linux: 'experimental',
  win32: 'stable',
}

interface Group {
  port: number
  bind: LocalPortBind
  pid: number | null
  name: string | null
  startedAt: number | null
  owned: boolean
  ipv4: boolean
  path: string | null
}

function assemble(result: CaptureResult, t0: number): { entries: PortInventoryEntry[]; truncated: boolean } {
  const groups = new Map<string, Group>()
  for (const socket of result.sockets) {
    const info = socket.pid === null ? undefined : result.processes.get(socket.pid)
    const reused = info?.startedAt != null && info.startedAt > t0
    const owned = socket.pid !== null && info !== undefined && !reused && (socket.ownedHint ?? info.owned)
    const key = owned ? `p:${socket.pid}:${socket.port}` : `u:${socket.port}`
    const { bind, family } = classifyAddress(socket.address, socket.family)
    const existing = groups.get(key)
    if (existing) {
      if (BIND_RANK[bind] > BIND_RANK[existing.bind]) existing.bind = bind
      if (family === 'ipv4') existing.ipv4 = true
      continue
    }
    const rawName = owned ? info?.name ?? socket.name : null
    groups.set(key, {
      port: socket.port,
      bind,
      pid: owned ? socket.pid : null,
      name: rawName === null ? null : sanitizeProcessName(rawName),
      startedAt: owned ? info?.startedAt ?? null : null,
      owned,
      ipv4: family === 'ipv4',
      path: owned ? sanitizeExecutablePath(info?.path) : null,
    })
  }
  const sorted = Array.from(groups.values()).sort((a, b) => a.port - b.port || (a.pid ?? Infinity) - (b.pid ?? Infinity))
  const entries = sorted.slice(0, MAX_ENTRIES).map((group): PortInventoryEntry => {
    const known = group.name === null ? { via: null, knownService: null } : localPortProcessInfo(group.name, group.port)
    return {
      port: group.port,
      bind: group.bind,
      processName: group.name,
      pid: group.pid,
      ownedByCurrentUser: group.owned,
      via: known.via,
      startedAt: group.startedAt,
      knownService: known.knownService,
      ...(group.owned ? { ipv4: group.ipv4, executablePath: group.path } : {}),
    }
  })
  return { entries, truncated: sorted.length > MAX_ENTRIES }
}

export interface PortInventoryListOptions {
  /** 為 true 時一定在呼叫之後才開始新的查詢，不回傳也不加入較早開始的查詢。 */
  fresh?: boolean
}

export interface PortInventory {
  list(options?: PortInventoryListOptions): Promise<PortInventorySnapshot>
}

export function createPortInventory(deps: PortInventoryDependencies = {}): PortInventory {
  const platform = deps.platform ?? process.platform
  const now = deps.now ?? Date.now
  const context: CaptureContext = {
    run: deps.runner ?? defaultPortInventoryRunner,
    currentUid: deps.currentUid !== undefined ? deps.currentUid : process.getuid?.() ?? null,
    systemRoot: deps.systemRoot !== undefined ? deps.systemRoot : process.env.SystemRoot,
    fileExists: deps.fileExists ?? fs.existsSync,
    procFs: deps.procFs ?? DEFAULT_PROC_FS,
  }
  let cached: PortInventorySnapshot | null = null
  let failure: { error: PortInventoryUnavailableError; at: number } | null = null
  let inFlight: Promise<PortInventorySnapshot> | null = null
  let queuedFresh: Promise<PortInventorySnapshot> | null = null

  async function capture(): Promise<PortInventorySnapshot> {
    const t0 = now()
    const supported = Object.hasOwn(CAPTURES, platform)
    if (!supported) throw unavailable()
    const key = platform as SupportedPlatform
    const { entries, truncated } = assemble(await CAPTURES[key](context), t0)
    return { entries, truncated, capturedAt: now(), platformSupport: PLATFORM_SUPPORT[key] }
  }

  function start(): Promise<PortInventorySnapshot> {
    const running = capture()
      .then(snapshot => {
        cached = snapshot
        failure = null
        return snapshot
      })
      .catch((error: unknown) => {
        failure = { error: error instanceof PortInventoryUnavailableError ? error : unavailable(), at: now() }
        throw failure.error
      })
      .finally(() => {
        if (inFlight === running) inFlight = null
      })
    inFlight = running
    return running
  }

  function startFresh(): Promise<PortInventorySnapshot> {
    if (queuedFresh) return queuedFresh
    const previous = inFlight
    const queued: Promise<PortInventorySnapshot> = (previous ? previous.then(() => undefined, () => undefined) : Promise.resolve()).then(() => {
      queuedFresh = null
      return start()
    })
    queuedFresh = queued
    return queued
  }

  return {
    list(options: PortInventoryListOptions = {}): Promise<PortInventorySnapshot> {
      if (options.fresh === true) return startFresh()
      const age = cached ? now() - cached.capturedAt : -1
      if (cached && age >= 0 && age < PORT_INVENTORY_CACHE_TTL_MS) return Promise.resolve(cached)
      const failureAge = failure ? now() - failure.at : -1
      if (failure && failureAge >= 0 && failureAge < PORT_INVENTORY_CACHE_TTL_MS) return Promise.reject(failure.error)
      return inFlight ?? queuedFresh ?? start()
    },
  }
}
