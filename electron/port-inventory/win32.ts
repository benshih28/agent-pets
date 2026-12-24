import { execFile } from 'node:child_process'
import path from 'node:path'
import { parseWindowsNetstat, parseWindowsProcesses } from '../port-inventory-parse.ts'
import { runOptional, runRequired, strictParse } from './tools.ts'
import type { CaptureContext, CaptureResult, CapturedSocket, PortPlatform, ProcessInfo } from './types.ts'

const SIGNAL_TIMEOUT_MS = 10_000
const DEFAULT_WINDOWS_ROOT = 'C:\\Windows'
const WINDOWS_ROOT_PATTERN = /^[A-Za-z]:\\[^"<>|?*\r\n]+$/
const WINDOWS_PROCESS_SCRIPT = [
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  '$m = @{}; Get-CimInstance -ClassName Win32_SessionProcess | ForEach-Object { $m[[int]$_.Dependent.Handle] = $_.Antecedent.LogonId }',
  "'self {0}' -f $m[$PID]",
  "Get-CimInstance -ClassName Win32_Process -Property ProcessId,CreationDate,Name,ExecutablePath | ForEach-Object { \"{0} {1} {2} {3}`t{4}\" -f $_.ProcessId, $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { '-' }), $(if ($m.ContainsKey([int]$_.ProcessId)) { $m[[int]$_.ProcessId] } else { '-' }), $_.Name, $_.ExecutablePath }",
].join('\n')
const WINDOWS_EXIT_IDENTITY_CHANGED = 3
// 先取得一個完整權限的 handle，再用同一個 handle 讀 StartTime 與結束程序：handle 開著時 pid 不會被重用，所以驗證與訊號之間沒有空檔。
// pid 與預期啟動時間只經由環境變數傳入，指令文字是固定的。
const WINDOWS_SIGNAL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'try { $p = [System.Diagnostics.Process]::GetProcessById([int]$env:AGENT_PETS_SIGNAL_PID); $null = $p.Handle } catch { exit 3 }',
  'if (([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() -ne [int64]$env:AGENT_PETS_SIGNAL_STARTED) { exit 3 }',
  "if ($env:AGENT_PETS_SIGNAL_FORCE -eq '1') { $p.Kill() } else { [void]$p.CloseMainWindow() }",
].join('; ')

function windowsRoot(systemRoot: string | undefined): string {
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
    processes.set(pid, { owned: table?.self != null && entry.logonId === table.self, name: entry.name, startedAt: entry.startedAt, path: entry.path, title: null })
  }
  const sockets = strictParse(parseWindowsNetstat, netstat).map((socket): CapturedSocket => ({ ...socket, ownedHint: null }))
  return { sockets, processes }
}

function defaultRunPowerShell(file: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise(resolve => {
    execFile(file, [...args], { shell: false, windowsHide: true, timeout: SIGNAL_TIMEOUT_MS, env }, error => {
      const code = (error as NodeJS.ErrnoException | null)?.code
      resolve(error === null ? 0 : typeof code === 'number' ? code : -1)
    })
  })
}

export const WIN32_PLATFORM: PortPlatform = {
  support: 'stable',
  capture: captureWin32,
  processTarget(deps, pid, startedAt) {
    const runPowerShell = deps.runPowerShell ?? defaultRunPowerShell
    const systemRoot = deps.systemRoot !== undefined ? deps.systemRoot : process.env.SystemRoot
    return {
      async signal(force) {
        const file = path.win32.join(windowsRoot(systemRoot), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        const code = await runPowerShell(file, ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', WINDOWS_SIGNAL_SCRIPT], {
          ...process.env,
          AGENT_PETS_SIGNAL_PID: String(pid),
          AGENT_PETS_SIGNAL_STARTED: String(startedAt),
          AGENT_PETS_SIGNAL_FORCE: force ? '1' : '0',
        })
        return code === WINDOWS_EXIT_IDENTITY_CHANGED ? 'gone' : 'sent'
      },
      close() {},
    }
  },
}
