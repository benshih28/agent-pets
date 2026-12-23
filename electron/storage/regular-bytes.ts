import * as fs from 'node:fs'

export type RegularBytesRead =
  | { status: 'ok', bytes: Uint8Array }
  | { status: 'too_large' }
  /** 不是一般檔案，或讀取途中被換掉、變短。讀不到時照拋系統錯誤。 */
  | { status: 'unsafe' }

// lstat → O_NOFOLLOW 開啟 → fstat 比對 dev/ino/size，防止檢查與讀取之間被換成 symlink。
export async function readRegularBytes(filePath: string, maxBytes: number): Promise<RegularBytesRead> {
  const link = await fs.promises.lstat(filePath)
  if (!link.isFile()) return { status: 'unsafe' }
  if (link.size > maxBytes) return { status: 'too_large' }
  const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== link.dev || opened.ino !== link.ino || opened.size !== link.size) return { status: 'unsafe' }
    const bytes = new Uint8Array(opened.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) return { status: 'unsafe' }
      offset += bytesRead
    }
    return { status: 'ok', bytes }
  } finally {
    try { await handle.close() } catch {}
  }
}
