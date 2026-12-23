import { evictOldest } from '#shared/utils/bounded-map.ts'
import { DAY_MS } from '#shared/utils/time.ts'
import { constants as fsConstants, type Dirent } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { isPathInside } from '../path-inside.ts'

const YIELD_EVERY = 25
const MAX_WALK_DEPTH = 8

export const yieldToEventLoop = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

export interface UsageFile {
  path: string
  dev: number
  ino: number
  size: number
  mtimeMs: number
}

interface DirectoryListing {
  mtimeMs: number
  ino: number
  cachedAt: number
  entries: Array<{ name: string, kind: 'file' | 'directory' | 'other' }>
}

export interface UsageScanCache {
  directories: Map<string, DirectoryListing>
  verifiedFiles: Map<string, { dev: number, ino: number, realPath: string }>
}

export function createUsageScanCache(): UsageScanCache {
  return { directories: new Map(), verifiedFiles: new Map() }
}

const LISTING_MAX_AGE_MS = 10 * 60_000
// A directory modified this recently might still gain entries within the same timestamp tick, so it is re-read instead of cached.
const LISTING_SETTLE_MS = 2_000
const MAX_CACHED_DIRECTORIES = 4096
const MAX_VERIFIED_FILES = 8192

// Codex stores sessions as YYYY/MM/DD; a date directory ending before the cutoff cannot hold importable records.
export function isExpiredDateDirectory(parts: readonly string[], cutoffMs: number): boolean {
  const [year, month, day] = parts
  if (year === undefined || !/^\d{4}$/.test(year)) return false
  const y = Number(year)
  if (month === undefined) return Date.UTC(y + 1, 0, 1) <= cutoffMs - DAY_MS
  if (!/^\d{2}$/.test(month)) return false
  const m = Number(month) - 1
  if (day === undefined) return Date.UTC(y, m + 1, 1) <= cutoffMs - DAY_MS
  if (!/^\d{2}$/.test(day)) return false
  // One day of slack for local-time vs UTC directory naming.
  return Date.UTC(y, m, Number(day) + 1) <= cutoffMs - DAY_MS
}

export async function filesUnder(
  root: string,
  maxFiles: number,
  minMtimeMs: number,
  cache: UsageScanCache,
  pruneDates: boolean,
  nowMs: number,
): Promise<UsageFile[]> {
  const files: UsageFile[] = []
  let realRoot: string
  let rootStat
  try {
    rootStat = await lstat(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return files
    realRoot = await realpath(root)
  } catch {
    return files
  }

  let visited = 0
  const visit = async (directory: string, directoryStat: { mtimeMs: number, ino: number }, depth: number, parts: string[]): Promise<void> => {
    if (files.length >= maxFiles || depth > MAX_WALK_DEPTH) return
    let listing = cache.directories.get(directory)
    if (
      !listing || listing.mtimeMs !== directoryStat.mtimeMs || listing.ino !== directoryStat.ino
      || nowMs - listing.cachedAt > LISTING_MAX_AGE_MS
    ) {
      let dirents: Dirent[]
      try {
        dirents = await readdir(directory, { withFileTypes: true })
      } catch {
        cache.directories.delete(directory)
        return
      }
      listing = {
        mtimeMs: directoryStat.mtimeMs,
        ino: directoryStat.ino,
        cachedAt: nowMs,
        entries: dirents.map(entry => ({
          name: entry.name,
          kind: entry.isSymbolicLink() ? 'other' : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
        })),
      }
      if (nowMs - directoryStat.mtimeMs > LISTING_SETTLE_MS) {
        cache.directories.delete(directory)
        cache.directories.set(directory, listing)
        evictOldest(cache.directories, MAX_CACHED_DIRECTORIES)
      } else {
        cache.directories.delete(directory)
      }
    }
    for (const entry of listing.entries) {
      if (files.length >= maxFiles) return
      if (entry.kind === 'other') continue
      if (entry.kind === 'directory' && pruneDates && isExpiredDateDirectory([...parts, entry.name], minMtimeMs)) continue
      visited += 1
      if (visited % YIELD_EVERY === 0) await yieldToEventLoop()
      const candidate = join(directory, entry.name)
      let stat
      try { stat = await lstat(candidate) } catch { continue }
      if (stat.isSymbolicLink()) continue
      if (stat.isFile() && stat.mtimeMs < minMtimeMs) continue
      if (stat.isDirectory()) {
        let realCandidate: string
        try { realCandidate = await realpath(candidate) } catch { continue }
        if (!isPathInside(realRoot, realCandidate)) continue
        await visit(candidate, stat, depth + 1, [...parts, entry.name])
      } else if (stat.isFile() && extname(entry.name).toLowerCase() === '.jsonl') {
        // Containment is verified once per (path, dev, ino); an unchanged identity is trusted afterwards.
        const known = cache.verifiedFiles.get(candidate)
        let realCandidate: string
        if (known && known.dev === stat.dev && known.ino === stat.ino) {
          realCandidate = known.realPath
        } else {
          try { realCandidate = await realpath(candidate) } catch { continue }
          if (!isPathInside(realRoot, realCandidate)) continue
          cache.verifiedFiles.delete(candidate)
          cache.verifiedFiles.set(candidate, { dev: stat.dev, ino: stat.ino, realPath: realCandidate })
          evictOldest(cache.verifiedFiles, MAX_VERIFIED_FILES)
        }
        files.push({ path: realCandidate, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs })
      }
    }
  }

  await visit(realRoot, rootStat, 0, [])
  return files
}

type UsageFileHandle = Awaited<ReturnType<typeof open>>

// Does not follow a final symlink and re-checks the opened inode is the one the walk verified (no swap between stat and open).
export async function openVerifiedUsageFile(
  filePath: string,
  expected: Pick<UsageFile, 'dev' | 'ino'>,
): Promise<{ handle: UsageFileHandle, size: number } | null> {
  let handle: UsageFileHandle | null = null
  try {
    const noFollow = (fsConstants as typeof fsConstants & { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0
    handle = await open(filePath, fsConstants.O_RDONLY | noFollow)
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino) {
      await handle.close().catch(() => undefined)
      return null
    }
    return { handle, size: opened.size }
  } catch {
    if (handle) await handle.close().catch(() => undefined)
    return null
  }
}
