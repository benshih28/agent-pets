import * as fs from 'node:fs'
import * as path from 'node:path'
import { pidTimestampTemporaryPath, writeFileAtomicSync } from './atomic-file-write.ts'
import { renameSyncWithRetry } from './fs-rename.ts'

export type RegularJsonRead =
  | { status: 'ok', value: unknown }
  | { status: 'missing' }
  /** 一般檔案，但太大或不是 JSON；可以備份後重建。 */
  | { status: 'corrupt' }
  /** symlink、非一般檔案、讀取途中被換掉或讀不到（error）；不可覆寫。 */
  | { status: 'unsafe', error?: unknown }

export function isErrorCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === code)
}

// lstat → O_NOFOLLOW 開啟 → fstat 比對 dev/ino，防止檢查與讀取之間被換成 symlink。
export function readRegularJson(filePath: string, maxBytes: number): RegularJsonRead {
  let descriptor: number | null = null
  try {
    const link = fs.lstatSync(filePath)
    if (!link.isFile()) return { status: 'unsafe' }
    if (link.size > maxBytes) return { status: 'corrupt' }
    descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    const stat = fs.fstatSync(descriptor)
    if (!stat.isFile() || stat.dev !== link.dev || stat.ino !== link.ino) return { status: 'unsafe' }
    if (stat.size > maxBytes) return { status: 'corrupt' }
    const text = fs.readFileSync(descriptor, 'utf8')
    try {
      return { status: 'ok', value: JSON.parse(text) as unknown }
    } catch {
      return { status: 'corrupt' }
    }
  } catch (error) {
    return isErrorCode(error, 'ENOENT') ? { status: 'missing' } : { status: 'unsafe', error }
  } finally {
    if (descriptor !== null) {
      try { fs.closeSync(descriptor) } catch {}
    }
  }
}

/** 讀不到、不安全或損壞都當沒有。 */
export function readJsonOrNull(filePath: string, maxBytes = 64 * 1024): unknown {
  const read = readRegularJson(filePath, maxBytes)
  return read.status === 'ok' ? read.value : null
}

/** 不存在或是一般檔案才可以被取代。 */
export function isReplaceableFile(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isFile()
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return true
    throw error
  }
}

export function writeJsonAtomic(filePath: string, value: unknown, indent = 2): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileAtomicSync(filePath, JSON.stringify(value, null, indent), {
    temporaryPath: pidTimestampTemporaryPath(filePath),
    mode: 0o600,
    enforceMode: true,
  })
}

/** 改名為第一個未使用的 `<檔名>.corrupt-<時間>`，回傳備份的路徑與時間。 */
export function setAsideCorruptFile(filePath: string, now = Date.now()): { path: string, timestamp: number } {
  let timestamp = now
  while (fs.existsSync(`${filePath}.corrupt-${timestamp}`)) timestamp += 1
  const backup = `${filePath}.corrupt-${timestamp}`
  renameSyncWithRetry(filePath, backup)
  return { path: backup, timestamp }
}

/** 只由本 app 寫入的 JSON 檔：內容損壞時，下一次寫入前先備份；不安全的檔案一律拒寫。 */
export class RecoverableJsonFile<T> {
  private readonly filePath: string
  private readonly maxBytes: number
  private readonly parse: (value: unknown) => T | null
  private readonly unsafeError: () => Error
  private state: 'clean' | 'corrupt' | 'unsafe' = 'clean'

  constructor(filePath: string, options: { maxBytes: number, parse(value: unknown): T | null, unsafeError(): Error }) {
    this.filePath = filePath
    this.maxBytes = options.maxBytes
    this.parse = options.parse
    this.unsafeError = options.unsafeError
  }

  get unsafe(): boolean {
    return this.state === 'unsafe'
  }

  /** 讀不出來，或曾經損毀而留有備份：目前的內容可能少了舊資料，不能拿來判斷什麼沒人用。 */
  mayMissData(): boolean {
    if (this.state !== 'clean') return true
    const backupPrefix = `${path.basename(this.filePath)}.corrupt-`
    try {
      return fs.readdirSync(path.dirname(this.filePath)).some(name => name.startsWith(backupPrefix))
    } catch (error) {
      return !isErrorCode(error, 'ENOENT')
    }
  }

  read(): T | null {
    const read = readRegularJson(this.filePath, this.maxBytes)
    const parsed = read.status === 'ok' ? this.parse(read.value) : null
    if (read.status === 'unsafe') this.state = 'unsafe'
    else this.state = read.status === 'missing' || parsed !== null ? 'clean' : 'corrupt'
    return parsed
  }

  write(value: unknown): void {
    if (this.unsafe || !isReplaceableFile(this.filePath)) throw this.unsafeError()
    if (this.state === 'corrupt') {
      if (fs.existsSync(this.filePath)) setAsideCorruptFile(this.filePath)
      this.state = 'clean'
    }
    writeJsonAtomic(this.filePath, value)
  }
}
