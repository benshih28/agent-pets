import { isPluginId, isPluginCommandId } from '#shared/types/id-patterns.ts'
import { isPluginDataTopic, type PluginDataTopic } from '#shared/types/plugin-data.ts'
import { isRecord } from '#shared/utils/value-guards.ts'

export interface PluginHostDescriptor {
  id: string
  entry: string
  revision?: string
  scheduleEnabled?: boolean
  scheduleMinIntervalSec?: number
  agentStatusEnabled?: boolean
  dataTopics?: PluginDataTopic[]
  commandIds?: string[]
}

const PLUGIN_ENTRY = /^(?!\/)(?!.*(?:^|\/)\.\.?\/)[^\\:]+\.js$/

export function isValidPluginHostDescriptor(value: unknown): value is PluginHostDescriptor {
  if (!isRecord(value) || !isPluginId(value.id)
    || typeof value.entry !== 'string' || value.entry.length > 512 || !PLUGIN_ENTRY.test(value.entry)) return false
  if (value.commandIds !== undefined && (!Array.isArray(value.commandIds) || value.commandIds.length > 10
    || value.commandIds.some(id => !isPluginCommandId(id))
    || new Set(value.commandIds).size !== value.commandIds.length)) return false
  if (value.dataTopics !== undefined && (!Array.isArray(value.dataTopics) || !value.dataTopics.every(isPluginDataTopic))) return false
  if (value.revision !== undefined && (typeof value.revision !== 'string' || value.revision.length > 128)) return false
  return !value.entry.split('/').some(segment => !segment || segment === '.' || segment === '..')
}

/** 這些欄位任一改變，執行中的 Worker 就得換掉。 */
export function needsWorkerRestart(running: PluginHostDescriptor, next: PluginHostDescriptor): boolean {
  return next.entry !== running.entry || next.revision !== running.revision
    || next.scheduleEnabled !== running.scheduleEnabled
    || next.scheduleMinIntervalSec !== running.scheduleMinIntervalSec
    || next.agentStatusEnabled !== running.agentStatusEnabled
    || (next.dataTopics ?? []).join() !== (running.dataTopics ?? []).join()
}
