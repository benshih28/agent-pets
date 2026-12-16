import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { windowsRoot } from './port-inventory.ts'
import { parseProcBootTime, parseProcStatStartTicks, parsePsProcesses, procStartedAtMs } from './port-inventory-parse.ts'

const SIGNAL_TIMEOUT_MS = 10_000
const PS_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C', LANG: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin', TZ: 'UTC0' }
const WINDOWS_EXIT_IDENTITY_CHANGED = 3
// 先取得一個完整權限的 handle，再用同一個 handle 讀 StartTime 與結束程序：handle 開著時 pid 不會被重用，所以驗證與訊號之間沒有空檔。
// pid 與預期啟動時間只經由環境變數傳入，指令文字是固定的。
const WINDOWS_SIGNAL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'try { $p = [System.Diagnostics.Process]::GetProcessById([int]$env:AGENT_PETS_SIGNAL_PID); $null = $p.Handle } catch { exit 3 }',
  'if (([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() -ne [int64]$env:AGENT_PETS_SIGNAL_STARTED) { exit 3 }',
  "if ($env:AGENT_PETS_SIGNAL_FORCE -eq '1') { $p.Kill() } else { [void]$p.CloseMainWindow() }",
].join('; ')

export type ProcessSignalOutcome = 'sent' | 'gone'

export interface ProcessControl {
  /**
   * 送出結束要求；`gone` 表示 pid 已不是 `startedAt` 那個程序。程序是否真的結束要用 isAlive 判斷，所以訊號本身失敗不丟錯。
   */
  signal(pid: number, startedAt: number, force: boolean): Promise<ProcessSignalOutcome>
  isAlive(pid: number): boolean
}

export interface ProcessControlDependencies {
  platform?: NodeJS.Platform
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void
  runPowerShell?: (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<number>
  readIdentity?: (pid: number) => number | null | Promise<number | null>
  systemRoot?: string
}

function defaultRunPowerShell(file: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise(resolve => {
    execFile(file, [...args], { shell: false, windowsHide: true, timeout: SIGNAL_TIMEOUT_MS, env }, error => {
      const code = (error as NodeJS.ErrnoException | null)?.code
      resolve(error === null ? 0 : typeof code === 'number' ? code : -1)
    })
  })
}

// Linux 以 /proc 同步讀取，讀取與 kill 之間不讓出事件迴圈；macOS 只能以 ps 取得（秒級）。
function defaultReadIdentity(platform: NodeJS.Platform): ((pid: number) => number | null | Promise<number | null>) | null {
  if (platform === 'linux') {
    return pid => {
      try {
        const boot = parseProcBootTime(readFileSync('/proc/stat', 'utf8'))
        const ticks = parseProcStatStartTicks(readFileSync(`/proc/${pid}/stat`, 'utf8'))
        return boot === null || ticks === null ? null : procStartedAtMs(boot, ticks)
      } catch { return null }
    }
  }
  if (platform === 'darwin') {
    return pid => new Promise(resolve => {
      execFile('/bin/ps', ['-o', 'pid=,uid=,lstart=,comm=', '-p', String(pid)], { shell: false, timeout: SIGNAL_TIMEOUT_MS, env: PS_ENV, encoding: 'utf8' }, (error, stdout) => {
        resolve(error ? null : parsePsProcesses(stdout).get(pid)?.startedAt ?? null)
      })
    })
  }
  return null
}

function isSignalablePid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 1
}

export function createProcessControl(deps: ProcessControlDependencies = {}): ProcessControl {
  const platform = deps.platform ?? process.platform
  const kill = deps.kill ?? ((pid, signal) => { process.kill(pid, signal) })
  const runPowerShell = deps.runPowerShell ?? defaultRunPowerShell
  const readIdentity = deps.readIdentity ?? defaultReadIdentity(platform)
  const systemRoot = deps.systemRoot !== undefined ? deps.systemRoot : process.env.SystemRoot
  return {
    async signal(pid, startedAt, force) {
      if (!isSignalablePid(pid) || !Number.isSafeInteger(startedAt)) return 'gone'
      if (platform === 'win32') {
        const file = path.win32.join(windowsRoot(systemRoot), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        const code = await runPowerShell(file, ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', WINDOWS_SIGNAL_SCRIPT], {
          ...process.env,
          AGENT_PETS_SIGNAL_PID: String(pid),
          AGENT_PETS_SIGNAL_STARTED: String(startedAt),
          AGENT_PETS_SIGNAL_FORCE: force ? '1' : '0',
        })
        return code === WINDOWS_EXIT_IDENTITY_CHANGED ? 'gone' : 'sent'
      }
      if (!readIdentity) return 'gone'
      if (await readIdentity(pid) !== startedAt) return 'gone'
      try { kill(pid, force ? 'SIGKILL' : 'SIGTERM') } catch {}
      return 'sent'
    },
    isAlive(pid) {
      if (!isSignalablePid(pid)) return false
      try {
        kill(pid, 0)
        return true
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM'
      }
    },
  }
}
