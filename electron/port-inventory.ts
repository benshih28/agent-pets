import { execFile } from 'node:child_process'
import {
  localPortProcessInfo,
  type LocalPortBind,
  type PortInventoryEntry,
  type PortInventorySnapshot,
} from '#shared/types/local-ports.ts'
import { classifyAddress, sanitizeExecutablePath, sanitizeProcessName } from './port-inventory-parse.ts'
import { DEFAULT_PROC_FS } from './port-inventory/linux.ts'
import { portPlatform } from './port-inventory/platforms.ts'
import { PortInventoryUnavailableError, unavailable } from './port-inventory/tools.ts'
import type { CaptureContext, CaptureResult, PortInventoryProcFs, PortInventoryRunner } from './port-inventory/types.ts'

export { PortInventoryUnavailableError }
export type { PortInventoryProcFs, PortInventoryRunner }

const TOOL_TIMEOUT_MS = 10_000
const MAX_BUFFER_BYTES = 8 * 1024 * 1024
const MAX_ENTRIES = 512
export const PORT_INVENTORY_CACHE_TTL_MS = 5000
const BIND_RANK: Readonly<Record<LocalPortBind, number>> = { loopback: 0, other: 1, all: 2 }

export interface PortInventoryDependencies {
  platform?: NodeJS.Platform
  runner?: PortInventoryRunner
  now?: () => number
  currentUid?: number | null
  systemRoot?: string
  procFs?: PortInventoryProcFs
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

interface Group {
  port: number
  bind: LocalPortBind
  pid: number | null
  name: string | null
  startedAt: number | null
  owned: boolean
  ipv4: boolean
  path: string | null
  title: string | null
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
      title: owned ? info?.title ?? null : null,
    })
  }
  const sorted = Array.from(groups.values()).sort((a, b) => a.port - b.port || (a.pid ?? Infinity) - (b.pid ?? Infinity))
  const entries = sorted.slice(0, MAX_ENTRIES).map((group): PortInventoryEntry => {
    const known = group.name === null ? { via: null, knownService: null } : localPortProcessInfo(group.name, group.port, group.title)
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
    procFs: deps.procFs ?? DEFAULT_PROC_FS,
  }
  let cached: PortInventorySnapshot | null = null
  let failure: { error: PortInventoryUnavailableError; at: number } | null = null
  let inFlight: Promise<PortInventorySnapshot> | null = null
  let queuedFresh: Promise<PortInventorySnapshot> | null = null

  async function capture(): Promise<PortInventorySnapshot> {
    const t0 = now()
    const implementation = portPlatform(platform)
    if (!implementation) throw unavailable()
    const { entries, truncated } = assemble(await implementation.capture(context), t0)
    return { entries, truncated, capturedAt: now(), platformSupport: implementation.support }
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
