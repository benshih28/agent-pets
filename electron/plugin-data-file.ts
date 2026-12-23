import { assertRealDirectory, ensureRealDirectory } from './storage/directory.ts'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { pidTimestampTemporaryPath, writeFileAtomicSync } from './storage/atomic-file-write.ts'
import { isErrorCode, isReplaceableFile, readRegularJson } from './storage/json-file.ts'
import { isPluginId } from '#shared/types/id-patterns.ts'
import { isRecord } from '#shared/utils/value-guards.ts'

export class PluginDataFileError extends Error {
  readonly code = 'plugin_data_unsafe'

  constructor() {
    super('Plugin data file is unsafe')
    this.name = 'PluginDataFileError'
  }
}

function requireDirectory(directory: string, create: boolean): void {
  const unsafe = () => new PluginDataFileError()
  if (create) ensureRealDirectory(directory, unsafe)
  else assertRealDirectory(directory, unsafe)
}

export function ensurePluginDataDirectory(userDataDirectory: string, pluginId: string, create: boolean): string {
  if (!path.isAbsolute(userDataDirectory) || !isPluginId(pluginId)) throw new TypeError('Plugin data path is invalid')
  const pluginsDirectory = path.join(userDataDirectory, 'plugins')
  const pluginDirectory = path.join(pluginsDirectory, pluginId)
  const dataDirectory = path.join(pluginDirectory, 'data')
  requireDirectory(pluginsDirectory, false)
  requireDirectory(pluginDirectory, false)
  if (create) requireDirectory(dataDirectory, true)
  else {
    try { requireDirectory(dataDirectory, false) } catch (error) {
      if (!isErrorCode(error, 'ENOENT')) throw error
    }
  }
  return dataDirectory
}

export function readPluginDataJson(filePath: string, maxBytes: number): Record<string, unknown> {
  const read = readRegularJson(filePath, maxBytes)
  if (read.status === 'missing') return Object.create(null) as Record<string, unknown>
  if (read.status === 'ok' && isRecord(read.value)) return read.value
  throw (read.status === 'unsafe' && read.error) || new PluginDataFileError()
}

export function writePluginDataJson(filePath: string, value: Record<string, unknown>): void {
  if (!isReplaceableFile(filePath)) throw new PluginDataFileError()
  writeFileAtomicSync(filePath, JSON.stringify(value), {
    temporaryPath: pidTimestampTemporaryPath(filePath),
    mode: 0o600,
    enforceMode: true,
  })
}

export function removePluginDataFile(filePath: string): void {
  try {
    const stat = fs.lstatSync(filePath)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new PluginDataFileError()
    fs.rmSync(filePath)
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return
    throw error
  }
}
