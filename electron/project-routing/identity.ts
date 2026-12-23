import { basename, isAbsolute, normalize, parse, resolve, sep } from 'node:path'
import { hexDigest, replaceControlChars } from '../safe-values.ts'

export interface ProjectIdentity {
  projectId: string
  displayName: string
}

interface FileKind {
  isSymbolicLink(): boolean
  isDirectory(): boolean
}

export interface ProjectFileSystem {
  lstat(path: string): FileKind
  stat(path: string): FileKind
  realpath(path: string): string
}

const MAX_PROJECT_PATH_LENGTH = 4_096
const MAX_DISPLAY_NAME_LENGTH = 96
const PROJECT_ID_LENGTH = 32
// Every event re-resolves the same raw path; the cache avoids a synchronous lstat/realpath on the main thread.
const MAX_PATH_CACHE = 512

/** 寫入並移到 Map 尾端，讓插入順序等同最近使用順序；超過上限就丟最舊的。 */
export function rememberRecent<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key)
  map.set(key, value)
  for (const oldest of map.keys()) {
    if (map.size <= limit) break
    map.delete(oldest)
  }
}

export function safeDisplayName(value: string): string {
  const clean = replaceControlChars(value, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DISPLAY_NAME_LENGTH)
  return clean || 'Project'
}

interface CanonicalizedPath {
  path: string
  // False when the filesystem couldn't be consulted. Callers must not cache an unverified result:
  // the same raw path can resolve differently once reachable, and a cached miss would never self-heal.
  verified: boolean
}

// Missing paths still get a stable normalized identity so a stopped workspace can be repaired later from the project picker.
function canonicalizeProjectPath(value: unknown, fileSystem: ProjectFileSystem): CanonicalizedPath | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PROJECT_PATH_LENGTH) return null
  if (!isAbsolute(value) || /[\u0000\r\n]/.test(value)) return null

  let candidate = resolve(normalize(value))
  let verified = false
  try {
    const stat = fileSystem.lstat(candidate)
    if (stat.isSymbolicLink()) {
      candidate = fileSystem.realpath(candidate)
      if (!fileSystem.stat(candidate).isDirectory()) return null
      verified = true
    } else if (!stat.isDirectory()) {
      return null
    } else {
      candidate = fileSystem.realpath(candidate)
      verified = true
    }
  } catch {
    // A hook can arrive just after a workspace is removed: keep the normalized identity, never read or write that path.
  }

  candidate = normalize(candidate)
  const root = parse(candidate).root
  while (candidate.length > root.length && (candidate.endsWith(sep) || candidate.endsWith('/'))) {
    candidate = candidate.slice(0, -1)
  }
  return { path: process.platform === 'win32' ? candidate.toLowerCase() : candidate, verified }
}

function identityForPath(canonicalPath: string, salt: string): ProjectIdentity {
  return {
    projectId: hexDigest(`agent-pets-project-v1:${salt}:${canonicalPath}`, PROJECT_ID_LENGTH),
    displayName: safeDisplayName(basename(canonicalPath) || parse(canonicalPath).root),
  }
}

export class ProjectIdentityResolver {
  private readonly salt: string
  private readonly fileSystem: ProjectFileSystem
  private readonly cache = new Map<string, ProjectIdentity | null>()

  constructor(salt: string, fileSystem: ProjectFileSystem) {
    this.salt = salt
    this.fileSystem = fileSystem
  }

  resolve(value: unknown): ProjectIdentity | null {
    if (typeof value !== 'string') return null
    const cached = this.cache.get(value)
    if (cached !== undefined) {
      rememberRecent(this.cache, value, cached, MAX_PATH_CACHE)
      return cached
    }

    const canonical = canonicalizeProjectPath(value, this.fileSystem)
    const identity = canonical ? identityForPath(canonical.path, this.salt) : null
    // An unverified miss must be retried on every call so it can self-heal once the path exists again.
    if (canonical?.verified || identity === null) rememberRecent(this.cache, value, identity, MAX_PATH_CACHE)
    return identity
  }
}
