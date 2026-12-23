import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { clampClaudePermissionWaitSeconds } from '#shared/types/permission.ts'
import { writeTextAtomic, writeTextAtomicAsync, type ConfigWriteResult } from '../safe-config-write.ts'
import { escapeCmdQuotedPath } from '../hook-command-line.ts'
import { ensureDir, readFile, readFileAsync, writeManagedAsync } from './files.ts'
import { requireNodeBin } from './node-runtime.ts'
import {
  IS_WIN,
  claudePermissionRespondPath,
  eventTokenPath,
  hookScriptDeployPath,
  hookScriptPath,
  hookWrapperPath,
  integrationsDir,
  presentationMcpScriptPath,
} from './paths.ts'
import { ensureTokenAsync } from './tokens.ts'

export function syncClaudePermissionRespondOptIn(waitSeconds: number | null): void {
  const filePath = claudePermissionRespondPath()
  if (waitSeconds === null) {
    fs.rmSync(filePath, { force: true })
    return
  }
  const content = `${JSON.stringify({ enabled: true, waitSeconds: clampClaudePermissionWaitSeconds(waitSeconds) })}\n`
  if (readFile(filePath) === content) return
  ensureDir(hookScriptDeployPath())
  writeTextAtomic(filePath, content, { mode: 0o600 })
  if (!IS_WIN) {
    try { fs.chmodSync(filePath, 0o600) } catch {}
  }
}

export function ensurePresentationMcpScript(): void {
  const sourcePath = path.join(integrationsDir(), 'presentation-mcp.mjs')
  const source = readFile(sourcePath)
  if (source !== null) writeTextAtomic(presentationMcpScriptPath(), source)
}

export async function ensurePresentationMcpScriptAsync(): Promise<void> {
  const source = await readFileAsync(path.join(integrationsDir(), 'presentation-mcp.mjs'))
  if (source !== null) await writeTextAtomicAsync(presentationMcpScriptPath(), source)
}

async function hookScriptContentAsync(): Promise<string> {
  return fsp.readFile(path.join(integrationsDir(), 'agent-hook.mjs'), 'utf-8')
}

async function hookWrapperContentAsync(strict: boolean): Promise<string> {
  return (await fsp.readFile(path.join(integrationsDir(), 'agent-hook.cmd'), 'utf-8'))
    .replace('__NODE_EXECUTABLE__', () => escapeCmdQuotedPath(requireNodeBin(strict)))
}

export async function installHookScript(strict = true): Promise<ConfigWriteResult[]> {
  await ensureTokenAsync(eventTokenPath(), 'event')
  await fsp.mkdir(hookScriptDeployPath(), { recursive: true })
  const results = [await writeManagedAsync(hookScriptPath(), await hookScriptContentAsync())]
  if (IS_WIN) {
    results.push(await writeManagedAsync(hookWrapperPath(), await hookWrapperContentAsync(strict)))
  }
  if (!IS_WIN) {
    try { await fsp.chmod(hookScriptPath(), 0o700) } catch {}
  }
  return results
}

// 面板每次開啟都會跑健康檢查，全部用非同步 I/O，不在主程序同步讀檔。
export async function hookScriptIsCurrent(): Promise<boolean> {
  try {
    const [deployed, bundled] = await Promise.all([readFileAsync(hookScriptPath()), hookScriptContentAsync()])
    return deployed !== null && deployed === bundled
  } catch {
    return true // bundle unreadable: do not raise a false alarm
  }
}
