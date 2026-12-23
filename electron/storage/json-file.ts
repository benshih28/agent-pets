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

/** 讀不到、不安全或損壞都當沒有；結果不能拿來改寫同一個檔案，那要用 `RecoverableJsonFile`。 */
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

function unusedCorruptBackup(filePath: string, now: number): { path: string, timestamp: number } {
  let timestamp = now
  while (fs.existsSync(`${filePath}.corrupt-${timestamp}`)) timestamp += 1
  return { path: `${filePath}.corrupt-${timestamp}`, timestamp }
}

/** 改名為第一個未使用的 `<檔名>.corrupt-<時間>`，回傳備份的路徑與時間。 */
export function setAsideCorruptFile(filePath: string, now = Date.now()): { path: string, timestamp: number } {
  const backup = unusedCorruptBackup(filePath, now)
  renameSyncWithRetry(filePath, backup.path)
  return backup
}

/** 解析器必須交代有沒有丟掉看不懂的部分；`complete: false` 時，下一次寫入前會先備份原檔。 */
export interface ParsedJson<T> {
  value: T
  complete: boolean
}

export interface RecoverableJsonFileOptions<T> {
  maxBytes: number
  /** 整份看不懂時回傳 null。 */
  parse(value: unknown): ParsedJson<T> | null
  /** 檔案不存在或整份損毀時的內容。 */
  empty(): T
  /** 省略時原樣寫出。 */
  serialize?(value: T): unknown
  /** symlink 或目錄：拒絕寫入，或比照損毀移開後重建。 */
  irregular: 'refuse' | 'set-aside'
  unsafeError(): Error
}

/**
 * 只由本 app 寫入的 JSON 檔。讀到（或確定不存在）之前不能寫入，所以暫時讀不到時的預設值不會蓋掉使用者的資料。
 */
export class RecoverableJsonFile<T> {
  private readonly filePath: string
  private readonly options: RecoverableJsonFileOptions<T>
  /** null 代表還沒成功讀過。 */
  private loaded: { value: T } | null = null
  private lossy = false

  constructor(filePath: string, options: RecoverableJsonFileOptions<T>) {
    this.filePath = filePath
    this.options = options
  }

  /** 上一次 `get` 沒讀到。這裡不重讀：呼叫端手上的值就是那一次的預設值。 */
  get unsafe(): boolean {
    return this.loaded === null
  }

  /** 讀不到時回傳 `empty()` 但不記住，下次呼叫會重讀。 */
  get(): T {
    this.loaded ??= this.load()
    return this.loaded ? this.loaded.value : this.options.empty()
  }

  /** 讀不出來、有看不懂的部分，或曾經損毀而留有備份：目前的內容可能少了舊資料，不能拿來判斷什麼沒人用。 */
  mayMissData(): boolean {
    if (this.unsafe || this.lossy) return true
    const backupPrefix = `${path.basename(this.filePath)}.corrupt-`
    try {
      return fs.readdirSync(path.dirname(this.filePath)).some(name => name.startsWith(backupPrefix))
    } catch (error) {
      return !isErrorCode(error, 'ENOENT')
    }
  }

  write(value: T): void {
    const replaceable = isReplaceableFile(this.filePath)
    if (this.unsafe || (!replaceable && this.options.irregular === 'refuse')) throw this.options.unsafeError()
    const stored = this.options.serialize ? this.options.serialize(value) : value
    // 寫得進去就一定要讀得回來。
    if (Buffer.byteLength(JSON.stringify(stored, null, 2)) > this.options.maxBytes) throw new RangeError('file would be too large to read back')
    if (!replaceable) setAsideCorruptFile(this.filePath)
    else if (this.lossy && fs.existsSync(this.filePath)) {
      // 用複製而不是改名：之後的寫入若失敗，原檔還在原位。
      fs.copyFileSync(this.filePath, unusedCorruptBackup(this.filePath, Date.now()).path, fs.constants.COPYFILE_EXCL)
    }
    this.lossy = false
    writeJsonAtomic(this.filePath, stored)
    this.loaded = { value }
  }

  private load(): { value: T } | null {
    const read = readRegularJson(this.filePath, this.options.maxBytes)
    if (read.status === 'unsafe' && (read.error !== undefined || this.options.irregular === 'refuse')) return null
    const parsed = read.status === 'ok' ? this.options.parse(read.value) : null
    this.lossy = read.status !== 'missing' && !parsed?.complete
    return { value: parsed ? parsed.value : this.options.empty() }
  }
}
