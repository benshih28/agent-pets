import { errorMessage } from './error-message.ts'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { pidTimestampTemporaryPath, writeFileAtomicSync } from './storage/atomic-file-write.ts'
import { readRegularJson, setAsideCorruptFile } from './storage/json-file.ts'
import type {
  ProjectMcpProjectRecord,
  ProjectMcpRegistrySnapshot,
  ProjectMcpSetupSummary,
} from '#shared/types/project-mcp.ts'
import { inspectProjectMcp, type ProjectMcpInstallOptions } from './project-mcp-setup.ts'
import { isRecord } from '#shared/utils/value-guards.ts'

const MAX_PROJECTS = 128
// 一筆最長是 4096 字元的路徑，UTF-8 不超過 12 KiB，再加兩個時間；達到專案上限時仍讀得回來。
const MAX_REGISTRY_BYTES = MAX_PROJECTS * 16 * 1024

interface StoredProjectMcpEntry {
  projectPath: string
  registeredAt: string
  lastCheckedAt: string
}

function isSafeAbsolutePath(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 4_096
    && path.isAbsolute(value)
    && !/[\u0000\r\n]/.test(value)
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = path.resolve(left)
  const normalizedRight = path.resolve(right)
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight
}

function isRegularDirectory(directoryPath: string): boolean {
  try {
    const stat = fs.lstatSync(directoryPath)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

function projectName(projectPath: string): string {
  return path.basename(projectPath) || projectPath
}

function highLevelStatus(
  summary: ProjectMcpSetupSummary,
): ProjectMcpProjectRecord['status'] {
  const statuses = summary.results.map(result => result.status)
  if (statuses.some(status => status === 'error')) return 'error'
  if (statuses.some(status => status === 'conflict')) return 'conflict'
  if (statuses.some(status => status === 'stale')) return 'stale'
  if (statuses.every(status => status === 'already_configured')) return 'connected'
  return 'partial'
}

function safeStoredEntry(value: unknown): StoredProjectMcpEntry | null {
  if (!isRecord(value) || !isSafeAbsolutePath(value.projectPath)) return null
  const registeredAt = typeof value.registeredAt === 'string' ? value.registeredAt : ''
  const lastCheckedAt = typeof value.lastCheckedAt === 'string' ? value.lastCheckedAt : registeredAt
  if (!registeredAt || !lastCheckedAt) return null
  return { projectPath: path.resolve(value.projectPath), registeredAt, lastCheckedAt }
}

/** 內容損毀或不是一般檔案；和暫時讀不到不同，可以移開後重建。 */
class CorruptProjectMcpRegistryError extends Error {}

interface StoredEntries {
  entries: StoredProjectMcpEntry[]
  /** 這版看不懂的項目，寫入時原樣留在檔案裡。 */
  unreadable: unknown[]
}

function readStoredEntries(filePath: string): StoredEntries {
  const read = readRegularJson(filePath, MAX_REGISTRY_BYTES)
  if (read.status === 'missing') return { entries: [], unreadable: [] }
  if (read.status === 'unsafe' && read.error !== undefined) throw read.error
  if (read.status !== 'ok') throw new CorruptProjectMcpRegistryError('Project MCP registry is not a regular JSON file or is too large')
  if (!Array.isArray(read.value)) throw new CorruptProjectMcpRegistryError('Project MCP registry must contain an array')
  const entries: StoredProjectMcpEntry[] = []
  const unreadable: unknown[] = []
  for (const value of read.value) {
    const entry = safeStoredEntry(value)
    if (!entry || entries.length >= MAX_PROJECTS) unreadable.push(value)
    else if (!entries.some(existing => samePath(existing.projectPath, entry.projectPath))) entries.push(entry)
  }
  return { entries, unreadable }
}

function writeStoredEntries(filePath: string, { entries, unreadable }: StoredEntries): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  if (fs.existsSync(filePath)) {
    const stat = fs.lstatSync(filePath)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('Refusing to replace an unsafe project MCP registry file')
    }
  }
  const text = `${JSON.stringify([...entries, ...unreadable], null, 2)}\n`
  if (Buffer.byteLength(text) > MAX_REGISTRY_BYTES) throw new Error('Project MCP registry would be too large to read back')
  writeFileAtomicSync(filePath, text, {
    temporaryPath: pidTimestampTemporaryPath(filePath),
    mode: 0o600,
    enforceMode: true,
  })
}

export interface ProjectMcpRegistryStoreOptions {
  now?: () => string
}

export class ProjectMcpRegistryStore {
  private readonly filePath: string
  private readonly now: () => string
  private lastRead: StoredProjectMcpEntry[] | null = null

  constructor(filePath: string, options: ProjectMcpRegistryStoreOptions = {}) {
    this.filePath = filePath
    this.now = options.now ?? (() => new Date().toISOString())
  }

  private read(): StoredEntries {
    const stored = readStoredEntries(this.filePath)
    this.lastRead = stored.entries
    return stored
  }

  register(projectPath: string): void {
    if (!isSafeAbsolutePath(projectPath)) throw new Error('Project MCP registry path must be absolute')
    const resolved = path.resolve(projectPath)
    const { entries, unreadable } = this.read()
    const current = entries.find(entry => samePath(entry.projectPath, resolved))
    const timestamp = this.now()
    const next = current
      ? entries.map(entry => samePath(entry.projectPath, resolved)
        ? { ...entry, projectPath: resolved, lastCheckedAt: timestamp }
        : entry)
      : [
          ...entries,
          { projectPath: resolved, registeredAt: timestamp, lastCheckedAt: timestamp },
        ]
    if (next.length > MAX_PROJECTS) throw new Error(`Project MCP registry supports at most ${MAX_PROJECTS} projects`)
    writeStoredEntries(this.filePath, { entries: next, unreadable })
  }

  has(projectPath: string): boolean {
    if (!isSafeAbsolutePath(projectPath)) return false
    let entries = this.lastRead
    // 讀不到時沿用上一次讀到的，從沒讀到過就不能回答：呼叫端會把「沒登記」的專案在失敗時移除。
    try { entries = this.read().entries } catch (error) { if (!entries) throw error }
    return entries!.some(entry => samePath(entry.projectPath, path.resolve(projectPath)))
  }

  forget(projectPath: string): boolean {
    if (!isSafeAbsolutePath(projectPath)) return false
    const resolved = path.resolve(projectPath)
    const { entries, unreadable } = this.read()
    const next = entries.filter(entry => !samePath(entry.projectPath, resolved))
    if (next.length === entries.length) return false
    writeStoredEntries(this.filePath, { entries: next, unreadable })
    return true
  }

  // A pure read must not touch disk.
  list(options: ProjectMcpInstallOptions): ProjectMcpRegistrySnapshot {
    let entries: StoredProjectMcpEntry[]
    let recovered = false
    try {
      entries = this.read().entries
    } catch (error) {
      if (!(error instanceof CorruptProjectMcpRegistryError)) throw error
      try { setAsideCorruptFile(this.filePath) } catch { /* leave it in place; the list is still empty */ }
      this.lastRead = []
      entries = []
      recovered = true
    }
    const projects: ProjectMcpProjectRecord[] = []
    const timestamp = this.now()

    for (const entry of entries) {
      if (!isRegularDirectory(entry.projectPath)) {
        projects.push({
          projectPath: entry.projectPath,
          projectName: projectName(entry.projectPath),
          registeredAt: entry.registeredAt,
          lastCheckedAt: entry.lastCheckedAt,
          status: 'missing',
          results: [],
        })
        continue
      }

      let summary: ProjectMcpSetupSummary
      try {
        summary = inspectProjectMcp(entry.projectPath, options)
      } catch (error) {
        projects.push({
          projectPath: entry.projectPath,
          projectName: projectName(entry.projectPath),
          registeredAt: entry.registeredAt,
          lastCheckedAt: timestamp,
          status: 'error',
          results: [],
          error: errorMessage(error),
        })
        continue
      }
      projects.push({
        projectPath: summary.projectPath ?? entry.projectPath,
        projectName: projectName(summary.projectPath ?? entry.projectPath),
        registeredAt: entry.registeredAt,
        lastCheckedAt: timestamp,
        status: highLevelStatus(summary),
        results: summary.results,
      })
    }

    return { ok: true, projects, ...(recovered ? { recovered: true } : {}) }
  }
}
