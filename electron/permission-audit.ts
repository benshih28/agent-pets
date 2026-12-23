import * as fs from 'node:fs'
import * as path from 'node:path'
import type { PermissionDecisionSource, PermissionDecisionValue, PermissionRequestStatus, PermissionRisk } from '#shared/types/permission.ts'
import { renameSyncWithRetry } from './storage/fs-rename.ts'

export interface PermissionAuditRecord {
  requestId: string
  adapterId: string
  agentId: string
  sessionId: string
  generation: number
  receivedAt: number
  resolvedAt: number
  status: PermissionRequestStatus
  decision?: PermissionDecisionValue
  decidedBy?: PermissionDecisionSource
  terminalReason: string
  /** Never the description or arguments. */
  action?: string
  risk?: PermissionRisk
}

// permission-broker 的記憶體稽核清單也用這個上限，兩邊筆數不該各自漂移。
export const MAX_AUDIT_RECORDS = 500
const TRIM_EVERY = 100
const MAX_AUDIT_READ_BYTES = 512 * 1024
let appendsSinceTrim = 0

export function appendPermissionAudit(filePath: string, record: Readonly<PermissionAuditRecord>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.appendFileSync(filePath, `${JSON.stringify(sanitizeAuditRecord(record))}\n`, { encoding: 'utf8', mode: 0o600 })
  appendsSinceTrim += 1
  if (appendsSinceTrim >= TRIM_EVERY) {
    appendsSinceTrim = 0
    trimPermissionAudit(filePath)
  }
  if (process.platform !== 'win32') {
    try { fs.chmodSync(filePath, 0o600) } catch {}
  }
}

export function readPermissionAudit(filePath: string, limit = MAX_AUDIT_RECORDS): PermissionAuditRecord[] {
  let text: string
  try {
    text = readTail(filePath, MAX_AUDIT_READ_BYTES)
  } catch {
    return []
  }
  const records: PermissionAuditRecord[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      const value: unknown = JSON.parse(line)
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        records.push(sanitizeAuditRecord(value as PermissionAuditRecord))
      }
    } catch {
      // A torn final line (crash mid-append) is skipped.
    }
  }
  return records.slice(-Math.max(1, limit))
}

export function clearPermissionAudit(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true })
  } catch {}
  appendsSinceTrim = 0
}

function readTail(filePath: string, maxBytes: number): string {
  const descriptor = fs.openSync(filePath, 'r')
  try {
    const size = fs.fstatSync(descriptor).size
    if (size <= maxBytes) return fs.readFileSync(descriptor, 'utf8')
    const buffer = Buffer.alloc(maxBytes)
    fs.readSync(descriptor, buffer, 0, maxBytes, size - maxBytes)
    const text = buffer.toString('utf8')
    // The first line is probably cut in half.
    return text.slice(text.indexOf('\n') + 1)
  } finally {
    fs.closeSync(descriptor)
  }
}

// The append counter only lives in memory, so an oversized file from earlier runs is trimmed here.
export function trimPermissionAuditOnStartup(filePath: string, legacyJsonPath?: string): void {
  try {
    if (legacyJsonPath) fs.rmSync(legacyJsonPath, { force: true })
  } catch {}
  try {
    const stat = fs.statSync(filePath)
    if (stat.isFile() && stat.size > MAX_AUDIT_READ_BYTES / 4) trimPermissionAudit(filePath)
  } catch {}
}

// 以行為單位保留最新的紀錄，不需要看得懂內容；讀不到就這次不修剪。
function trimPermissionAudit(filePath: string): void {
  let lines: string[]
  try {
    lines = readTail(filePath, MAX_AUDIT_READ_BYTES).split('\n').filter(Boolean).slice(-MAX_AUDIT_RECORDS)
  } catch {
    return
  }
  const tempPath = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(tempPath, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSyncWithRetry(tempPath, filePath)
}

function sanitizeAuditRecord(record: Readonly<PermissionAuditRecord>): PermissionAuditRecord {
  return {
    requestId: record.requestId,
    adapterId: record.adapterId,
    agentId: record.agentId,
    sessionId: record.sessionId,
    generation: record.generation,
    receivedAt: record.receivedAt,
    resolvedAt: record.resolvedAt,
    status: record.status,
    ...(record.decision ? { decision: record.decision } : {}),
    ...(record.decidedBy ? { decidedBy: record.decidedBy } : {}),
    terminalReason: record.terminalReason,
    ...(typeof record.action === 'string' ? { action: record.action.slice(0, 80) } : {}),
    ...(record.risk ? { risk: record.risk } : {}),
  }
}
