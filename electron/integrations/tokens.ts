import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { writeFileAtomic, writeFileAtomicSync } from '../storage/atomic-file-write.ts'
import { ensureDir } from './files.ts'
import { IS_WIN, eventTokenPath, hookScriptDeployPath, permissionTokenPath, presentationTokenPath } from './paths.ts'

// A full cleanup followed by a reinstall in the same session must re-use the value the running servers already hold.
const tokenCache = new Map<string, string>()

const TOKEN_PATTERN = /^[a-f0-9]{64}$/i

function assertRegularTokenFile(stat: fs.Stats, label: string): void {
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Agent Pets ${label} token path is not a regular file`)
  }
}

// 隨機後綴：同一毫秒內兩次寫入也不會撞到 `wx` 的 EEXIST。
function tokenTemporaryPath(tokenPath: string): string {
  return path.join(path.dirname(tokenPath), `.${path.basename(tokenPath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
}

// 暫存檔 + rename：直接以 'w' 開啟會先截斷成空檔，hook 恰好讀到空 token 就會靜默略過事件；rename 也取代了 symlink 空窗。
const TOKEN_WRITE_OPTIONS = { mode: 0o600, enforceMode: true, fsync: true } as const

// 啟動時事件 server 立刻要用 token，所以同步版留著。
function ensureToken(tokenPath: string, label: string): string {
  const dir = hookScriptDeployPath()
  ensureDir(dir)
  if (!IS_WIN) {
    try { fs.chmodSync(dir, 0o700) } catch {}
  }

  let stat: fs.Stats | null = null
  try {
    stat = fs.lstatSync(tokenPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (stat) {
    assertRegularTokenFile(stat, label)
    const existing = fs.readFileSync(tokenPath, 'utf8').trim()
    if (TOKEN_PATTERN.test(existing)) {
      if (!IS_WIN) {
        try { fs.chmodSync(tokenPath, 0o600) } catch {}
      }
      tokenCache.set(tokenPath, existing)
      return existing
    }
  }

  const token = tokenCache.get(tokenPath) ?? randomBytes(32).toString('hex')
  writeFileAtomicSync(tokenPath, `${token}\n`, { temporaryPath: tokenTemporaryPath(tokenPath), ...TOKEN_WRITE_OPTIONS })
  tokenCache.set(tokenPath, token)
  return token
}

export async function ensureTokenAsync(tokenPath: string, label: string): Promise<string> {
  const dir = hookScriptDeployPath()
  await fsp.mkdir(dir, { recursive: true })
  if (!IS_WIN) {
    try { await fsp.chmod(dir, 0o700) } catch {}
  }

  let stat: fs.Stats | null = null
  try {
    stat = await fsp.lstat(tokenPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (stat) {
    assertRegularTokenFile(stat, label)
    const existing = (await fsp.readFile(tokenPath, 'utf8')).trim()
    if (TOKEN_PATTERN.test(existing)) {
      if (!IS_WIN) {
        try { await fsp.chmod(tokenPath, 0o600) } catch {}
      }
      tokenCache.set(tokenPath, existing)
      return existing
    }
  }

  const token = tokenCache.get(tokenPath) ?? randomBytes(32).toString('hex')
  await writeFileAtomic(tokenPath, `${token}\n`, { temporaryPath: tokenTemporaryPath(tokenPath), ...TOKEN_WRITE_OPTIONS })
  tokenCache.set(tokenPath, token)
  return token
}

export function ensureEventToken(): string {
  return ensureToken(eventTokenPath(), 'event')
}

export function ensurePermissionToken(): string {
  return ensureToken(permissionTokenPath(), 'permission')
}

export function ensurePresentationToken(): string {
  return ensureToken(presentationTokenPath(), 'presentation')
}
