import { constants as fsConstants } from 'node:fs'
import { open, readdir, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentFamilyKey } from '#shared/types/agent.ts'
import { asRecord } from '#shared/utils/value-guards.ts'
import { pidIsAlive } from './pid-is-alive.ts'

// 安全邊界：檔案位置由主程序從 agent 設定目錄組出來；只取 pid 與 session id，其他欄位不保存、不離開這個檔案。
// 登記檔的格式不是公開契約：看不懂就當成不知道（由狀態期限接手）。

const MAX_REGISTRATION_BYTES = 64 * 1024

interface ProcessRegistration {
  pid: number
  sessionId: string
  /** pid 所屬的 Linux namespace；不是 Linux 寫的就沒有。 */
  linuxNamespace: string | null
}

interface ProcessRegistryFormat {
  directory: string
  fileName: RegExp
  parse(record: Record<string, unknown>, fileName: string): ProcessRegistration | null
}

// Claude Code 正常結束時會刪掉自己的檔案，被強制結束時會留下來。同目錄的 `.key` 是憑證，不可以讀。
const claudeRegistry: ProcessRegistryFormat = {
  directory: 'sessions',
  fileName: /^[1-9]\d{0,9}\.json$/,
  parse({ pid, sessionId, pidDomain }, fileName) {
    if (typeof pid !== 'number' || `${pid}.json` !== fileName || typeof sessionId !== 'string' || !sessionId) return null
    const linuxNamespace = typeof pidDomain === 'string' && pidDomain.startsWith('linux:')
      ? /pid:\[\d+\]$/.exec(pidDomain)?.[0] ?? 'unknown'
      : null
    return { pid, sessionId, linuxNamespace }
  },
}

// Codex 只留下沒有內容的鎖檔，pid 只在含對話內容的除錯資料庫裡；OpenCode 沒有登記。
const PROCESS_REGISTRIES = Object.freeze({
  claude: claudeRegistry,
  codex: null,
  opencode: null,
} as const satisfies Record<AgentFamilyKey, ProcessRegistryFormat | null>)

async function readRegistration(filePath: string): Promise<Record<string, unknown> | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    const noFollow = (fsConstants as typeof fsConstants & { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0
    handle = await open(filePath, fsConstants.O_RDONLY | noFollow)
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > MAX_REGISTRATION_BYTES) return null
    return asRecord(JSON.parse(await handle.readFile('utf8')))
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

export interface ProcessProbe {
  isAlive(pid: number): boolean
  processNamespace(): Promise<string | null> | string | null
}

const realProbe: ProcessProbe = {
  isAlive: pidIsAlive,
  processNamespace: () => readlink('/proc/self/ns/pid').catch(() => null),
}

/** 登記過的程序全部都不在了的 session；pid 被別的程序重用時會當成還在。 */
export async function endedSessions(
  family: AgentFamilyKey,
  configDir: string,
  probe: ProcessProbe = realProbe,
): Promise<ReadonlySet<string>> {
  const format = PROCESS_REGISTRIES[family]
  if (!format) return new Set()
  const directory = join(configDir, format.directory)
  const names = (await readdir(directory).catch(() => [])).filter(name => format.fileName.test(name))
  const namespace = await probe.processNamespace()
  const ended = new Set<string>()
  const running = new Set<string>()
  await Promise.all(names.map(async name => {
    const record = await readRegistration(join(directory, name))
    const registration = record && format.parse(record, name)
    if (!registration) return
    // 共用設定目錄的容器有自己的 pid 編號，在這裡查不到不代表結束。
    const visible = registration.linuxNamespace === null || registration.linuxNamespace === namespace
    const group = visible && !probe.isAlive(registration.pid) ? ended : running
    group.add(registration.sessionId)
  }))
  for (const sessionId of running) ended.delete(sessionId)
  return ended
}
