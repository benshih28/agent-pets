import type { LocalPortPlatformSupport } from '#shared/types/local-ports.ts'
import type { SocketRecord } from '../port-inventory-parse.ts'

export type SupportedPlatform = 'darwin' | 'linux' | 'win32'

export interface PortInventoryRunner {
  (file: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }): Promise<{ stdout: string; exitCode: number }>
}

export interface PortInventoryProcFs {
  readFile(target: string): Promise<string>
  readdir(target: string): Promise<string[]>
  readlink(target: string): Promise<string>
}

export interface ProcessInfo {
  owned: boolean
  name: string | null
  startedAt: number | null
  path: string | null
  /** argv[0]：程序可以隨時改寫，不能當成執行檔名稱。 */
  title: string | null
}

export interface CapturedSocket extends SocketRecord {
  ownedHint: boolean | null
}

export interface CaptureResult {
  sockets: CapturedSocket[]
  processes: Map<number, ProcessInfo>
}

export interface CaptureContext {
  run: PortInventoryRunner
  currentUid: number | null
  systemRoot: string | undefined
  procFs: PortInventoryProcFs
}

export type ProcessSignalOutcome = 'sent' | 'gone'

/** 一次結束流程裡的單一目標程序；呼叫端用完一定要 close。 */
export interface ProcessTarget {
  /** `gone` 表示 pid 已不是當初那個程序；訊號本身失敗不丟錯。 */
  signal(force: boolean): Promise<ProcessSignalOutcome>
  close(): void
}

export type ReadProcessIdentity = (pid: number) => number | null | Promise<number | null>

/** pidfd_open／pidfd_send_signal，沿用核心慣例：失敗回傳負的 errno。 */
export interface PidfdApi {
  open(pid: number): number
  send(fd: number, signal: number): number
  close(fd: number): void
}

export interface ProcessControlDependencies {
  platform?: NodeJS.Platform
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void
  runPowerShell?: (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<number>
  readIdentity?: ReadProcessIdentity
  /** 只有 Linux 使用；`null` 表示不用 pidfd，走比對後 kill。 */
  pidfd?: PidfdApi | null
  systemRoot?: string
}

export interface PlatformControlDependencies extends ProcessControlDependencies {
  kill: (pid: number, signal: NodeJS.Signals | 0) => void
}

export interface PortPlatform {
  support: LocalPortPlatformSupport
  capture(context: CaptureContext): Promise<CaptureResult>
  processTarget(deps: PlatformControlDependencies, pid: number, startedAt: number): ProcessTarget
}
