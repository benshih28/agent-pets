import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import { writeTextAtomicAsync, type ConfigWriteResult } from '../safe-config-write.ts'

export function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true })
  }
}

// Files Agent Pets fully owns need no backup; rewritten only when the content differs so the outcome can report "unchanged".
export async function writeManagedAsync(filePath: string, content: string): Promise<ConfigWriteResult> {
  if ((await readFileAsync(filePath)) === content) return { status: 'unchanged', path: filePath, backupPath: null }
  await writeTextAtomicAsync(filePath, content)
  return { status: 'written', path: filePath, backupPath: null }
}

export async function fileExistsAsync(filePath: string): Promise<boolean> {
  try {
    await fsp.access(filePath)
    return true
  } catch {
    return false
  }
}

export function readFile(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null
  return fs.readFileSync(filePath, 'utf-8')
}

export async function readFileAsync(filePath: string): Promise<string | null> {
  try {
    return await fsp.readFile(filePath, 'utf-8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}

export async function removeFile(filePath: string): Promise<void> {
  await fsp.rm(filePath, { force: true })
}
