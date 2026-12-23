import * as fs from 'node:fs'
import * as path from 'node:path'
import { isPathInside } from './path-inside.ts'

export function safeJoin(base: string, ...parts: string[]): string | null {
  const root = path.resolve(base)
  const resolvedPath = path.resolve(root, ...parts)
  return isPathInside(root, resolvedPath) ? resolvedPath : null
}

export async function readRegularFileWithin(root: string, relativePath: string, maxBytes: number): Promise<Buffer | null> {
  const candidate = safeJoin(root, relativePath)
  if (!candidate) return null
  let handle: Awaited<ReturnType<typeof fs.promises.open>> | null = null
  try {
    const rootReal = await fs.promises.realpath(root)
    const candidateStat = await fs.promises.lstat(candidate)
    if (!candidateStat.isFile() || candidateStat.isSymbolicLink() || candidateStat.size > maxBytes) return null
    const candidateReal = await fs.promises.realpath(candidate)
    if (!isPathInside(rootReal, candidateReal)) return null
    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0
    handle = await fs.promises.open(candidateReal, fs.constants.O_RDONLY | noFollow)
    const opened = await handle.stat()
    if (!opened.isFile() || opened.size > maxBytes) return null
    const data = await handle.readFile()
    return data.length <= maxBytes ? data : null
  } catch {
    return null
  } finally {
    try { await handle?.close() } catch {}
  }
}

export function contentTypeFor(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case '.html': return 'text/html; charset=utf-8'
    case '.js': return 'text/javascript; charset=utf-8'
    case '.css': return 'text/css; charset=utf-8'
    case '.json': return 'application/json; charset=utf-8'
    case '.png': return 'image/png'
    case '.jpg':
    case '.jpeg': return 'image/jpeg'
    case '.webp': return 'image/webp'
    case '.woff2': return 'font/woff2'
    default: return 'application/octet-stream'
  }
}
