// Staging lives beside custom/ on the same filesystem so every install step is a single rename.
// A crash leaves the old pet, the new pet, or a backup that recoverStale() restores on the next start.

import type { BigIntStats, Dirent } from 'node:fs'
import { mkdir, opendir, readdir, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { ensureDirectoryWithin } from '../storage/contained-files.ts'
import type { PetImportCommitResult, PetImportConflict, PetImportPreview } from '#shared/types/pet-import.ts'
import { errorCode, fsyncDirectory, lstatOrNull, writeNewFileDurably } from '../storage/durable-files.ts'
import { PET_JSON_FILE, petJsonFor, SPRITE_FILE, type ParsedPetKit } from './kit.ts'

export const PET_IMPORT_STAGING_DIRNAME = '.pet-import-staging'
export const PET_IMPORT_TOKEN_PATTERN = /^[0-9a-f]{32}$/
const STAGE_PATTERN = /^stage-[0-9a-f]{32}$/
const BACKUP_PATTERN = /^backup-[0-9a-f]{32}-(.{1,64})$/
const MAX_RECOVERY_ENTRIES = 64
const MAX_RECOVERY_LISTED = 1024
const MAX_SUFFIX = 99
const REPLACED_MARKER = '.replaced'
const RESTORE_FAILED = 'E_RESTORE_FAILED'
const DEFAULT_TTL_MS = 10 * 60 * 1000
interface PendingImport {
  token: string
  directory: string
  pet: Omit<ParsedPetKit, 'sprite'>
  targetFingerprint: string
  conflict: PetImportConflict | null
  expectedState: string
  timer: ReturnType<typeof setTimeout>
}

export interface PetImportStagingOptions {
  root: string
  sanitizePetId(value: string): string | null
  builtinPetIds(): Promise<Iterable<string>>
  ttlMs?: number
  previewUrl?(token: string): string
  renameDirectory?(from: string, to: string): Promise<void>
  restoreDirectory?(from: string, to: string): Promise<void>
}

function fingerprintOf(stats: BigIntStats | null, children: Array<BigIntStats | null>): string {
  if (!stats) return 'absent'
  if (!stats.isDirectory() || stats.isSymbolicLink()) return `other:${stats.mode}`
  const parts = [`dir:${stats.dev}:${stats.ino}:${stats.mtimeNs}`]
  for (const child of children) parts.push(child ? `${child.ino}:${child.size}:${child.mtimeNs}` : '-')
  return parts.join('|')
}

export class PetImportStaging {
  private readonly root: string
  private readonly customRoot: string
  private readonly stagingRoot: string
  private readonly pending = new Map<string, PendingImport>()
  private readonly ttlMs: number
  private queue: Promise<unknown> = Promise.resolve()

  private readonly options: PetImportStagingOptions

  constructor(options: PetImportStagingOptions) {
    this.options = options
    this.root = resolve(options.root)
    this.customRoot = join(this.root, 'custom')
    this.stagingRoot = join(this.root, PET_IMPORT_STAGING_DIRNAME)
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  private previewUrl(token: string): string {
    return this.options.previewUrl?.(token) ?? `agent-pets://import-preview/${token}/spritesheet`
  }

  previewDirectory(token: string): string | null {
    if (typeof token !== 'string' || !PET_IMPORT_TOKEN_PATTERN.test(token)) return null
    return this.pending.get(token)?.directory ?? null
  }

  private async targetFingerprint(folder: string): Promise<string> {
    const directory = join(this.customRoot, folder)
    const stats = await lstatOrNull(directory)
    if (!stats || !stats.isDirectory() || stats.isSymbolicLink()) return fingerprintOf(stats, [])
    return fingerprintOf(stats, [
      await lstatOrNull(join(directory, PET_JSON_FILE)),
      await lstatOrNull(join(directory, SPRITE_FILE)),
    ])
  }

  private async takenIds(): Promise<{ folders: Map<string, string>; builtIn: Set<string> }> {
    // Case-insensitive on purpose: macOS and Windows file systems are.
    const folders = new Map<string, string>()
    try {
      for (const entry of await readdir(this.customRoot, { withFileTypes: true })) {
        folders.set(entry.name.toLowerCase(), entry.name)
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error
    }
    const builtIn = new Set<string>()
    for (const id of await this.options.builtinPetIds()) builtIn.add(String(id).toLowerCase())
    return { folders, builtIn }
  }

  private async describe(pending: Omit<PendingImport, 'targetFingerprint' | 'conflict' | 'expectedState'>): Promise<Pick<PendingImport, 'targetFingerprint' | 'conflict' | 'expectedState'>> {
    const { folders, builtIn } = await this.takenIds()
    const key = pending.pet.id.toLowerCase()
    const existingFolder = folders.get(key)
    const isBuiltIn = builtIn.has(key)
    let conflict: PetImportConflict | null = null
    if (existingFolder || isBuiltIn) {
      let suggestedId = ''
      let suffix = 0
      for (let n = 2; n <= MAX_SUFFIX && !suggestedId; n += 1) {
        const tail = `-${n}`
        const candidate = this.options.sanitizePetId(`${pending.pet.id.slice(0, 64 - tail.length)}${tail}`)
        if (candidate && !folders.has(candidate.toLowerCase()) && !builtIn.has(candidate.toLowerCase())) {
          suggestedId = candidate
          suffix = n
        }
      }
      if (!suggestedId) throw new Error('Could not find a free pet id')
      conflict = {
        id: existingFolder ?? pending.pet.id,
        builtIn: isBuiltIn,
        suggestedId,
        suggestedDisplayName: `${pending.pet.displayName.slice(0, 58)} (${suffix})`,
      }
    }
    const targetFingerprint = existingFolder ? await this.targetFingerprint(existingFolder) : 'absent'
    const expectedState = createHash('sha256')
      .update(`${pending.token}\0${pending.pet.id}\0${targetFingerprint}\0${conflict?.suggestedId ?? ''}\0${conflict?.builtIn ?? ''}`)
      .digest('hex')
      .slice(0, 32)
    return { targetFingerprint, conflict, expectedState }
  }

  private preview(pending: PendingImport): PetImportPreview {
    const { warnings: _atlasWarnings, ...atlas } = pending.pet.atlas
    return {
      token: pending.token,
      expectedState: pending.expectedState,
      id: pending.pet.id,
      displayName: pending.pet.displayName,
      kind: pending.pet.kind,
      atlas,
      warnings: [...pending.pet.warnings],
      autoBehaviors: [...pending.pet.autoBehaviors],
      conflict: pending.conflict ? { ...pending.conflict } : null,
      previewUrl: this.previewUrl(pending.token),
    }
  }

  stage(parsed: ParsedPetKit): Promise<PetImportPreview> {
    return this.exclusive(async () => {
      for (const token of [...this.pending.keys()]) await this.discard(token)
      await ensureDirectoryWithin(this.root, this.stagingRoot)
      const token = randomBytes(16).toString('hex')
      const directory = join(this.stagingRoot, `stage-${token}`)
      await mkdir(directory, { mode: 0o700 })
      try {
        const { sprite, ...pet } = parsed
        await writeNewFileDurably(join(directory, SPRITE_FILE), sprite)
        await writeNewFileDurably(join(directory, PET_JSON_FILE), petJsonFor(pet, pet.id, pet.displayName))
        await fsyncDirectory(directory)
        const base = { token, directory, pet, timer: setTimeout(() => { void this.cancel(token) }, this.ttlMs) }
        base.timer.unref?.()
        const pending: PendingImport = { ...base, ...(await this.describe(base)) }
        this.pending.set(token, pending)
        return this.preview(pending)
      } catch (error) {
        await rm(directory, { recursive: true, force: true }).catch(() => undefined)
        throw error
      }
    })
  }

  cancel(token: unknown): Promise<boolean> {
    return this.exclusive(() => this.discard(token))
  }

  private async discard(token: unknown): Promise<boolean> {
    if (typeof token !== 'string') return false
    const pending = this.pending.get(token)
    if (!pending) return false
    this.pending.delete(token)
    clearTimeout(pending.timer)
    await rm(pending.directory, { recursive: true, force: true }).catch(() => undefined)
    return true
  }

  // expectedState is re-checked against the destination so a stale dialog can never overwrite a pet the user did not see.
  commit(token: unknown, decision: unknown, expectedState: unknown): Promise<PetImportCommitResult> {
    return this.exclusive(async () => {
      const pending = typeof token === 'string' ? this.pending.get(token) : undefined
      if (!pending) return { ok: false, code: 'E_IMPORT_EXPIRED', error: 'This import preview has expired. Choose the zip again.' }
      if (decision !== 'install' && decision !== 'replace' && decision !== 'keep-both') {
        return { ok: false, code: 'E_IMPORT_DECISION', error: 'Unknown import decision' }
      }
      if (typeof expectedState !== 'string' || expectedState !== pending.expectedState) {
        return { ok: false, code: 'E_IMPORT_STATE_CHANGED', error: 'The pet list changed. Review the import again.', preview: this.preview(pending) }
      }
      const valid = pending.conflict
        ? decision === 'keep-both' || (decision === 'replace' && !pending.conflict.builtIn)
        : decision === 'install'
      if (!valid) return { ok: false, code: 'E_IMPORT_DECISION', error: 'Unknown import decision' }

      const fresh = await this.describe(pending)
      if (fresh.expectedState !== pending.expectedState) {
        Object.assign(pending, fresh)
        return { ok: false, code: 'E_IMPORT_STATE_CHANGED', error: 'The pet list changed. Review the import again.', preview: this.preview(pending) }
      }

      try {
        await ensureDirectoryWithin(this.root, this.customRoot)
        const keepBoth = decision === 'keep-both' && pending.conflict
        const id = keepBoth ? pending.conflict!.suggestedId : pending.pet.id
        const displayName = keepBoth ? pending.conflict!.suggestedDisplayName : pending.pet.displayName
        // Rewritten for every decision so an earlier keep-both attempt can never leak its suffixed id.
        const temporary = join(pending.directory, `${PET_JSON_FILE}.tmp`)
        await rm(temporary, { force: true })
        await writeNewFileDurably(temporary, petJsonFor(pending.pet, id, displayName))
        await rename(temporary, join(pending.directory, PET_JSON_FILE))
        await fsyncDirectory(pending.directory)
        const target = join(this.customRoot, id)
        if (decision === 'replace' && pending.conflict) {
          await this.replaceDirectory(pending.conflict.id, target, pending)
        } else {
          if (await lstatOrNull(target)) throw Object.assign(new Error('Destination appeared'), { code: 'EEXIST' })
          await rename(pending.directory, target)
          await fsyncDirectory(this.customRoot)
        }
        this.pending.delete(pending.token)
        clearTimeout(pending.timer)
        await fsyncDirectory(this.stagingRoot)
        return { ok: true, id, displayName }
      } catch (error) {
        if (errorCode(error) === RESTORE_FAILED) {
          await this.discard(pending.token)
          return { ok: false, code: 'E_IMPORT_FAILED', error: 'Could not install the imported pet' }
        }
        // A destination that changed underneath us needs user review; anything else is a real failure.
        const refreshed = await this.describe(pending).catch(() => null)
        if (refreshed && refreshed.expectedState !== pending.expectedState && this.pending.has(pending.token)) {
          Object.assign(pending, refreshed)
          return { ok: false, code: 'E_IMPORT_STATE_CHANGED', error: 'The pet list changed. Review the import again.', preview: this.preview(pending) }
        }
        await this.discard(pending.token)
        return { ok: false, code: 'E_IMPORT_FAILED', error: 'Could not install the imported pet' }
      }
    })
  }

  private async replaceDirectory(existingFolder: string, target: string, pending: PendingImport): Promise<void> {
    const existing = join(this.customRoot, existingFolder)
    const stats = await lstatOrNull(existing)
    if (!stats || !stats.isDirectory() || stats.isSymbolicLink()) throw Object.assign(new Error('Existing pet is not a directory'), { code: 'ENOTDIR' })
    // The backup name records the original folder so recoverStale() can put it back after a crash.
    const backup = join(this.stagingRoot, `backup-${randomBytes(16).toString('hex')}-${existingFolder}`)
    const renameDirectory = this.options.renameDirectory ?? rename
    await renameDirectory(existing, backup)
    try {
      await renameDirectory(pending.directory, target)
    } catch (error) {
      try {
        await (this.options.restoreDirectory ?? rename)(backup, existing)
      } catch {
        // The old pet now exists only as the backup: never re-preview (the destination looks free).
        throw Object.assign(new Error('Could not restore the previous pet'), { code: RESTORE_FAILED })
      }
      throw error
    }
    await fsyncDirectory(this.customRoot)
    // Only a backup carrying this marker belongs to a verified install and may be deleted.
    await writeNewFileDurably(join(backup, REPLACED_MARKER), '').catch(() => undefined)
    await fsyncDirectory(this.stagingRoot)
    await rm(backup, { recursive: true, force: true }).catch(() => undefined)
  }

  recoverStale(): Promise<{ removed: number; restored: number; kept: number }> {
    return this.exclusive(async () => {
      const result = { removed: 0, restored: 0, kept: 0 }
      const rootStats = await lstatOrNull(this.stagingRoot)
      if (!rootStats || !rootStats.isDirectory() || rootStats.isSymbolicLink()) return result
      let examined = 0
      let listed = 0
      const directory = await opendir(this.stagingRoot)
      const entries: Dirent[] = []
      try {
        for await (const entry of directory) {
          entries.push(entry)
          listed += 1
          if (listed >= MAX_RECOVERY_LISTED) break
        }
      } catch {}
      for (const entry of entries) {
        if (examined >= MAX_RECOVERY_ENTRIES) break
        const isStage = STAGE_PATTERN.test(entry.name)
        const backupMatch = BACKUP_PATTERN.exec(entry.name)
        if (!isStage && !backupMatch) continue
        examined += 1
        const path = join(this.stagingRoot, entry.name)
        const stats = await lstatOrNull(path)
        if (!stats || !stats.isDirectory() || stats.isSymbolicLink()) continue
        if ([...this.pending.values()].some(pending => pending.directory === path)) continue
        if (backupMatch && !(await lstatOrNull(join(path, REPLACED_MARKER)))) {
          // An unverified backup is the only copy of a pet: restore it, or keep it rather than delete it.
          const id = this.options.sanitizePetId(backupMatch[1])
          const target = id === backupMatch[1] ? join(this.customRoot, id) : null
          if (target && !(await lstatOrNull(target))) {
            try {
              await ensureDirectoryWithin(this.root, this.customRoot)
              await rename(path, target)
              result.restored += 1
              continue
            } catch {}
          }
          result.kept += 1
          continue
        }
        await rm(path, { recursive: true, force: true }).then(() => { result.removed += 1 }, () => undefined)
      }
      return result
    })
  }
}
