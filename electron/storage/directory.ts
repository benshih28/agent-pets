import * as fs from 'node:fs'
import * as path from 'node:path'
import { isErrorCode } from './json-file.ts'

// 「真實目錄」指目錄本身不是 symlink；上層路徑是否被導走另外用 isRedirected 檢查。

/** 不存在回 false；其他讀取錯誤照拋。 */
export function isRealDirectory(directory: string): boolean {
  try {
    return fs.lstatSync(directory).isDirectory()
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return false
    throw error
  }
}

export function isRedirected(directory: string): boolean {
  return path.resolve(fs.realpathSync(directory)) !== path.resolve(directory)
}

/** 不存在時照拋 ENOENT，存在但不是真實目錄時拋呼叫端的錯誤。 */
export function assertRealDirectory(directory: string, unsafe: () => Error): void {
  if (!fs.lstatSync(directory).isDirectory()) throw unsafe()
}

export function ensureRealDirectory(directory: string, unsafe: () => Error, options: { recursive?: boolean } = {}): void {
  try {
    fs.mkdirSync(directory, { recursive: options.recursive, mode: 0o700 })
  } catch (error) {
    if (!isErrorCode(error, 'EEXIST')) throw error
  }
  assertRealDirectory(directory, unsafe)
}

/** 連既有目錄的權限也收緊到只有本人可讀寫。 */
export function ensurePrivateDirectory(directory: string, unsafe: () => Error): void {
  ensureRealDirectory(directory, unsafe)
  if (process.platform !== 'win32') {
    try { fs.chmodSync(directory, 0o700) } catch {}
  }
}
