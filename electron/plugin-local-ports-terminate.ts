import { isProtectedProcessName, type PortInventoryEntry, type PortInventorySnapshot } from '#shared/types/local-ports.ts'
import type { PluginErrorCode } from '#shared/types/plugin-errors.ts'
import { findExactEntry, localPortsGateError, type PluginLocalPortsContext } from './plugin-local-ports-shared.ts'
import type { LocalPortTokenClaim, LocalPortTokenSigner } from './plugin-local-ports-token.ts'
import type { PortInventoryListOptions } from './port-inventory.ts'
import type { ProcessControl, ProcessTarget } from './port-inventory-process-control.ts'
import { KeyedLimiter } from './keyed-limiter.ts'

export const PLUGIN_LOCAL_PORTS_TERMINATE_PER_WINDOW = 10
export const PLUGIN_LOCAL_PORTS_TERMINATE_WINDOW_MS = 60_000
export const TERMINATE_CANCEL_LIMIT = 3
export const TERMINATE_CANCEL_COOLDOWN_MS = 10 * 60 * 1_000
export const TERMINATE_EXIT_WAIT_MS = 3_000
export const TERMINATE_EXIT_POLL_MS = 100

export type TerminateResultCode = 'terminated' | 'still_listening' | 'cancelled' | 'gone'
export type TerminateStage = 'graceful' | 'force'

export interface TerminateConfirmRequest {
  stage: TerminateStage
  pluginId: string
  port: number
  processName: string
  pid: number
  executablePath: string | null
}

export interface TerminateAuditRecord {
  pluginId: string
  port: number | null
  processName: string | null
  result: string
}

export type PluginPortTerminateResult =
  | { ok: true; value: { result: TerminateResultCode } }
  | { ok: false; error: PluginErrorCode }

export interface PluginPortTerminatorOptions {
  getContext: (pluginId: string) => PluginLocalPortsContext | null
  inventory: { list(options?: PortInventoryListOptions): Promise<PortInventorySnapshot> }
  ownPids: () => Iterable<number>
  ownPorts: () => Iterable<number>
  signer: LocalPortTokenSigner
  processControl: ProcessControl
  confirm: (request: TerminateConfirmRequest) => Promise<boolean>
  audit?: (record: TerminateAuditRecord) => void
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

interface OwnProcesses { pids: ReadonlySet<number>; ports: ReadonlySet<number> }

// 名稱比對是 fail-closed：冒用受保護名稱的程式只會變成不能結束。
const PROTECTION_RULES: readonly ((entry: PortInventoryEntry, own: OwnProcesses) => boolean)[] = [
  entry => !entry.ownedByCurrentUser,
  entry => entry.pid === null || entry.pid <= 1,
  entry => entry.startedAt === null,
  entry => entry.via !== null || entry.knownService !== null,
  entry => entry.processName === null || isProtectedProcessName(entry.processName),
  (entry, own) => entry.pid !== null && own.pids.has(entry.pid),
  (entry, own) => own.ports.has(entry.port),
]

type Revalidation =
  | { kind: 'match'; entry: PortInventoryEntry }
  | { kind: 'gone' | 'stale' | 'unavailable' }

interface TerminateOwner { pluginId: string, run: symbol }

type StageOutcome = { ok: true } | { ok: false; value: PluginPortTerminateResult }

function fail(error: PluginErrorCode): PluginPortTerminateResult {
  return { ok: false, error }
}

function done(result: TerminateResultCode): PluginPortTerminateResult {
  return { ok: true, value: { result } }
}

const REVALIDATION_FAILURE: Readonly<Record<'stale' | 'unavailable', PluginErrorCode>> = {
  stale: 'entry_stale',
  unavailable: 'port_inventory_unavailable',
}

export class PluginLocalPortTerminator {
  private readonly options: PluginPortTerminatorOptions
  private readonly limiters = new KeyedLimiter(PLUGIN_LOCAL_PORTS_TERMINATE_WINDOW_MS, PLUGIN_LOCAL_PORTS_TERMINATE_PER_WINDOW)
  private readonly cancels = new Map<string, { count: number; lastAt: number }>()
  private readonly pending = new Map<string, symbol>()

  constructor(options: PluginPortTerminatorOptions) {
    this.options = options
  }

  async terminate(pluginId: string, id: unknown, userActivated: unknown): Promise<PluginPortTerminateResult> {
    const subject: { port: number | null; processName: string | null } = { port: null, processName: null }
    const result = await this.run(pluginId, id, userActivated, subject)
    if (userActivated === true) {
      try { this.options.audit?.({ pluginId, ...subject, result: result.ok ? result.value.result : result.error }) } catch {}
    }
    return result
  }

  clearPlugin(pluginId: string): void {
    this.limiters.forget(pluginId)
    this.cancels.delete(pluginId)
    this.pending.delete(pluginId)
  }

  clear(): void {
    this.limiters.clear()
    this.cancels.clear()
    this.pending.clear()
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private sleep(ms: number): Promise<void> {
    return this.options.sleep?.(ms) ?? new Promise(resolve => setTimeout(resolve, ms))
  }

  private gateError(pluginId: string): PluginErrorCode | null {
    const error = localPortsGateError(this.options.getContext(pluginId), 'terminate')
    if (error === 'disabled') this.clearPlugin(pluginId)
    return error
  }

  private coolingDown(pluginId: string): boolean {
    const state = this.cancels.get(pluginId)
    if (!state || state.count < TERMINATE_CANCEL_LIMIT) return false
    if (this.now() - state.lastAt < TERMINATE_CANCEL_COOLDOWN_MS) return true
    this.cancels.delete(pluginId)
    return false
  }

  private async run(
    pluginId: string,
    id: unknown,
    userActivated: unknown,
    subject: { port: number | null; processName: string | null },
  ): Promise<PluginPortTerminateResult> {
    if (userActivated !== true) return fail('denied')
    const gateError = this.gateError(pluginId)
    if (gateError) return fail(gateError)
    if (this.coolingDown(pluginId)) return fail('denied')
    if (this.pending.has(pluginId) || !this.limiters.consume(pluginId, this.now())) return fail('rate_limited')
    const run = Symbol(pluginId)
    this.pending.set(pluginId, run)
    try {
      const verified = this.options.signer.verify(pluginId, id, this.now())
      if (!verified.ok) return fail(verified.error)
      return await this.execute({ pluginId, run }, verified.claim, subject)
    } finally {
      if (this.pending.get(pluginId) === run) this.pending.delete(pluginId)
    }
  }

  private async execute(
    owner: TerminateOwner,
    claim: LocalPortTokenClaim,
    subject: { port: number | null; processName: string | null },
  ): Promise<PluginPortTerminateResult> {
    const snapshot = await this.capture(false)
    if (!snapshot) return fail('port_inventory_unavailable')
    const listed = findExactEntry(snapshot, claim)
    if (!listed) return fail('entry_stale')
    subject.port = listed.port
    subject.processName = listed.processName
    if (this.isProtected(listed)) return fail('process_protected')

    const first = await this.confirmStage(owner, 'graceful', listed)
    if (!first.ok) return first.value
    const fresh = await this.revalidate(claim)
    if (fresh.kind === 'gone') return done('gone')
    if (fresh.kind !== 'match') return fail(REVALIDATION_FAILURE[fresh.kind])
    if (this.isProtected(fresh.entry)) return fail('process_protected')
    const pid = claim.pid as number
    // 兩段結束共用同一個目標，結束流程的每條路徑都要關閉它。
    const target = this.options.processControl.target(pid, claim.startedAt as number)
    try {
      return await this.endProcess(owner, claim, target, pid)
    } finally {
      target.close()
    }
  }

  private async endProcess(owner: TerminateOwner, claim: LocalPortTokenClaim, target: ProcessTarget, pid: number): Promise<PluginPortTerminateResult> {
    let exited = await this.signalAndWait(target, pid, false)

    if (!exited) {
      const pending = await this.revalidate(claim)
      if (pending.kind === 'unavailable') return fail('port_inventory_unavailable')
      if (pending.kind !== 'match') exited = true
      else {
        const second = await this.confirmStage(owner, 'force', pending.entry)
        if (!second.ok) return second.value
        const again = await this.revalidate(claim)
        if (again.kind === 'gone') exited = true
        else if (again.kind !== 'match') return fail(REVALIDATION_FAILURE[again.kind])
        else if (this.isProtected(again.entry)) return fail('process_protected')
        else {
          exited = await this.signalAndWait(target, pid, true)
        }
      }
    }

    // 已觀察到目標結束時，最後一次擷取只用來找其他仍在監聽的程序；擷取失敗不推翻已觀察到的結束。
    const after = await this.capture(true)
    const stillListening = !exited || (after?.entries.some(entry => entry.port === claim.port) ?? false)
    return done(stillListening ? 'still_listening' : 'terminated')
  }

  private async confirmStage({ pluginId, run }: TerminateOwner, stage: TerminateStage, entry: PortInventoryEntry): Promise<StageOutcome> {
    let confirmed: boolean
    try {
      confirmed = await this.options.confirm({
        stage, pluginId, port: entry.port, processName: entry.processName as string, pid: entry.pid as number,
        executablePath: entry.executablePath ?? null,
      })
    } catch {
      return { ok: false, value: fail('host_unavailable') }
    }
    // 等待期間清除過的話，這個答覆屬於上一次安裝。
    const gateError = this.gateError(pluginId) ?? (this.pending.get(pluginId) === run ? null : 'disabled')
    if (gateError) return { ok: false, value: fail(gateError) }
    if (confirmed) {
      this.cancels.delete(pluginId)
      return { ok: true }
    }
    this.cancels.set(pluginId, { count: (this.cancels.get(pluginId)?.count ?? 0) + 1, lastAt: this.now() })
    return { ok: false, value: done('cancelled') }
  }

  // 確認框可能開很久，所以確認之後一定重新擷取，不用快取也不加入較早開始的查詢。
  private async revalidate(claim: LocalPortTokenClaim): Promise<Revalidation> {
    const snapshot = await this.capture(true)
    if (!snapshot) return { kind: 'unavailable' }
    const entry = findExactEntry(snapshot, claim)
    if (entry) return { kind: 'match', entry }
    const absent = !snapshot.truncated && !snapshot.entries.some(item => item.pid === claim.pid || item.port === claim.port)
    return { kind: absent ? 'gone' : 'stale' }
  }

  private isProtected(entry: PortInventoryEntry): boolean {
    const own: OwnProcesses = { pids: new Set(this.options.ownPids()), ports: new Set(this.options.ownPorts()) }
    return PROTECTION_RULES.some(rule => rule(entry, own))
  }

  private async signalAndWait(target: ProcessTarget, pid: number, force: boolean): Promise<boolean> {
    const outcome = await target.signal(force)
    return outcome === 'gone' || await this.waitForExit(pid)
  }

  // 有界輪詢：最多 TERMINATE_EXIT_WAIT_MS ÷ TERMINATE_EXIT_POLL_MS 次睡眠、再多一次存活探測。
  private async waitForExit(pid: number): Promise<boolean> {
    const probes = Math.ceil(TERMINATE_EXIT_WAIT_MS / TERMINATE_EXIT_POLL_MS)
    for (let index = 0; index < probes; index += 1) {
      if (!this.options.processControl.isAlive(pid)) return true
      await this.sleep(TERMINATE_EXIT_POLL_MS)
    }
    return !this.options.processControl.isAlive(pid)
  }

  private async capture(fresh: boolean): Promise<PortInventorySnapshot | null> {
    try { return await this.options.inventory.list(fresh ? { fresh: true } : undefined) } catch { return null }
  }
}
