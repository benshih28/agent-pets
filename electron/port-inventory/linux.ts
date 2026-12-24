import { readFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import os from 'node:os'
import { parseProcBootTime, parseProcNetTcp, parseProcStatStartTicks, procStartedAtMs } from '../port-inventory-parse.ts'
import { loadPidfdApi } from './linux-pidfd.ts'
import { recheckTarget } from './posix.ts'
import { strictParse, unavailable } from './tools.ts'
import type { CaptureContext, CaptureResult, CapturedSocket, PidfdApi, PortInventoryProcFs, PortPlatform, ProcessInfo, ProcessTarget, ReadProcessIdentity } from './types.ts'

// comm 是執行緒名稱，程序可自行改寫（Node 會改成 MainThread）；exe 由核心維護，執行檔被刪除時附加此後綴。
const DELETED_EXE_SUFFIX = / \(deleted\)$/
const SOCKET_LINK = /^socket:\[(\d+)\]$/
const STATUS_REAL_UID = /^Uid:\s+(\d+)/m
// 核心沒有這個系統呼叫，或被 seccomp 擋下。
const PIDFD_UNAVAILABLE: ReadonlySet<number> = new Set([os.constants.errno.ENOSYS, os.constants.errno.EPERM])

export const DEFAULT_PROC_FS: PortInventoryProcFs = {
  readFile: target => fsPromises.readFile(target, 'utf8'),
  readdir: target => fsPromises.readdir(target),
  readlink: target => fsPromises.readlink(target),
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
    const title = (await readOptional(() => context.procFs.readFile(`/proc/${pid}/cmdline`)))?.split('\0', 1)[0] ?? null
    const ticks = bootTime === null ? null : parseProcStatStartTicks(await readOptional(() => context.procFs.readFile(`/proc/${pid}/stat`)) ?? '')
    const path = exe === null ? null : exe.replace(DELETED_EXE_SUFFIX, '')
    processes.set(pid, { owned: true, name: path, startedAt: bootTime === null || ticks === null ? null : procStartedAtMs(bootTime, ticks), path, title })
  }))
  const sockets: CapturedSocket[] = []
  for (const socket of listening) {
    const holders = socket.uid === context.currentUid ? Array.from(owners.get(socket.inode) ?? []).sort((a, b) => a - b) : []
    if (holders.length === 0) sockets.push({ pid: null, name: null, address: socket.address, port: socket.port, ownedHint: false })
    for (const pid of holders) sockets.push({ pid, name: null, address: socket.address, port: socket.port, ownedHint: true })
  }
  return { sockets, processes }
}

// 同步讀取，讀取與 kill 之間不讓出事件迴圈。uid 不是自己的就當作讀不到。
const readProcIdentity: ReadProcessIdentity = pid => {
  try {
    const uid = STATUS_REAL_UID.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1]
    if (uid === undefined || Number(uid) !== process.getuid?.()) return null
    const boot = parseProcBootTime(readFileSync('/proc/stat', 'utf8'))
    const ticks = parseProcStatStartTicks(readFileSync(`/proc/${pid}/stat`, 'utf8'))
    return boot === null || ticks === null ? null : procStartedAtMs(boot, ticks)
  } catch { return null }
}

// 順序固定：開 pidfd → 比對身分 → 對同一個 fd 送訊號。送訊號時 fd 指的程序若還活著，pid 在這段期間就沒換過人，
// 所以比對到的一定是它；若已結束，核心回 ESRCH，不會送到別的程序。
function pidfdTarget(api: PidfdApi, readIdentity: ReadProcessIdentity, fallback: ProcessTarget, pid: number, startedAt: number): ProcessTarget {
  let fd: number | null = null
  let unavailablePidfd = false
  const useFallback = (force: boolean) => {
    unavailablePidfd = true
    return fallback.signal(force)
  }
  return {
    async signal(force) {
      if (unavailablePidfd) return fallback.signal(force)
      if (fd === null) {
        const opened = api.open(pid)
        if (opened < 0) {
          if (PIDFD_UNAVAILABLE.has(-opened)) return useFallback(force)
          return -opened === os.constants.errno.ESRCH ? 'gone' : 'sent'
        }
        fd = opened
      }
      if (await readIdentity(pid) !== startedAt) return 'gone'
      const result = api.send(fd, os.constants.signals[force ? 'SIGKILL' : 'SIGTERM'])
      if (PIDFD_UNAVAILABLE.has(-result)) return useFallback(force)
      return -result === os.constants.errno.ESRCH ? 'gone' : 'sent'
    },
    close() {
      if (fd !== null) api.close(fd)
      fd = null
    },
  }
}

export const LINUX_PLATFORM: PortPlatform = {
  support: 'experimental',
  capture: captureLinux,
  processTarget(deps, pid, startedAt) {
    const readIdentity = deps.readIdentity ?? readProcIdentity
    const fallback = recheckTarget(readIdentity, deps.kill, pid, startedAt)
    const api = deps.pidfd === undefined ? loadPidfdApi() : deps.pidfd
    return api ? pidfdTarget(api, readIdentity, fallback, pid, startedAt) : fallback
  },
}
