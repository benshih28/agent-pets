import { execFile } from 'node:child_process'
import { parseLsof, parsePsProcesses } from '../port-inventory-parse.ts'
import { POSIX_ENV, recheckTarget } from './posix.ts'
import { runOptional, runTool, strictParse, unavailable } from './tools.ts'
import type { CaptureContext, CaptureResult, CapturedSocket, PortPlatform, ProcessInfo, ReadProcessIdentity } from './types.ts'

const SIGNAL_TIMEOUT_MS = 10_000
const LSOF_PATH = '/usr/sbin/lsof'
const PS_ARGS = ['-A', '-o', 'pid=,uid=,lstart=,comm='] as const
const PS_ENV: NodeJS.ProcessEnv = { ...POSIX_ENV, TZ: 'UTC0' }

// lsof 只保證前 9 個字元；名稱比這短就一定完整。
const LSOF_NAME_MIN = 9

/** 核心記的名稱（lsof）不會被程序改寫但可能截斷，所以 argv[0]（ps）只有和它相符時才用來補全。 */
function matchesExecutable(argv0: string, kernelName: string): boolean {
  const claimed = argv0.slice(argv0.lastIndexOf('/') + 1)
  return claimed === kernelName || (kernelName.length >= LSOF_NAME_MIN && claimed.startsWith(kernelName))
}

function posixProcesses(psStdout: string | null, currentUid: number | null, kernelNames: ReadonlyMap<number | null, string | null>): Map<number, ProcessInfo> {
  const processes = new Map<number, ProcessInfo>()
  if (psStdout === null || currentUid === null) return processes
  for (const [pid, entry] of parsePsProcesses(psStdout)) {
    const kernelName = kernelNames.get(pid) ?? null
    const executable = entry.name !== null && kernelName !== null && matchesExecutable(entry.name, kernelName) ? entry.name : null
    processes.set(pid, { owned: entry.uid === currentUid, name: executable ?? kernelName, startedAt: entry.startedAt, path: executable, title: entry.name })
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
  return { sockets, processes: posixProcesses(ps, context.currentUid, new Map(sockets.map(socket => [socket.pid, socket.name]))) }
}

// macOS 只能以 ps 取得啟動時間（秒級）。
const readPsIdentity: ReadProcessIdentity = pid => new Promise(resolve => {
  execFile('/bin/ps', ['-o', 'pid=,uid=,lstart=,comm=', '-p', String(pid)], { shell: false, timeout: SIGNAL_TIMEOUT_MS, env: PS_ENV, encoding: 'utf8' }, (error, stdout) => {
    resolve(error ? null : parsePsProcesses(stdout).get(pid)?.startedAt ?? null)
  })
})

export const DARWIN_PLATFORM: PortPlatform = {
  support: 'stable',
  capture: captureDarwin,
  processTarget: (deps, pid, startedAt) => recheckTarget(deps.readIdentity ?? readPsIdentity, deps.kill, pid, startedAt),
}
