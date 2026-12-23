import { execFile } from 'node:child_process'
import { parseLsof, parsePsProcesses } from '../port-inventory-parse.ts'
import { POSIX_ENV, recheckTarget } from './posix.ts'
import { runOptional, runTool, strictParse, unavailable } from './tools.ts'
import type { CaptureContext, CaptureResult, CapturedSocket, PortPlatform, ProcessInfo, ReadProcessIdentity } from './types.ts'

const SIGNAL_TIMEOUT_MS = 10_000
const LSOF_PATH = '/usr/sbin/lsof'
const PS_ARGS = ['-A', '-o', 'pid=,uid=,lstart=,comm='] as const
const PS_ENV: NodeJS.ProcessEnv = { ...POSIX_ENV, TZ: 'UTC0' }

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
