import * as fs from 'node:fs'
import * as path from 'node:path'
import { isOpaqueId128 as isIdentifier } from '#shared/types/id-patterns.ts'
import type { PermissionRisk } from '#shared/types/permission.ts'
import type { PermissionRequestInput } from './request-content.ts'
import {
  CLAUDE_FILE_EDIT_TOOLS,
  classifyClaudeFileEdit,
  classifyClaudeToolRisk,
  classifyPermissionRisk,
  isClaudeNetworkTool,
  isNetworkPermission,
} from '../permission-risk.ts'
import { CLAUDE_SOURCES, type CreatePayload } from './wire.ts'

/** 一筆請求在寵物上怎麼顯示、多危險、等多久；Claude 與 OpenCode 給的欄位不同，所以分開判斷。 */
export function describeRequest(payload: CreatePayload): Pick<PermissionRequestInput, 'projectId' | 'description' | 'details' | 'risk' | 'network' | 'ttlMs'> {
  const edit = claudeFileEdit(payload)
  const projectId = sanitizeProjectId(payload.project)
  return {
    ...(projectId ? { projectId } : {}),
    description: describePermission(payload, edit),
    ...(payload.title && payload.patterns?.length ? { details: payload.patterns } : {}),
    ...requestPolicy(payload, edit),
  }
}

function sanitizeProjectId(project: string | undefined): string | undefined {
  if (!project) return undefined
  const base = path.basename(project).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 128)
  return isIdentifier(base) ? base : undefined
}

function describePermission(payload: CreatePayload, edit: FileEdit | null): string {
  if (CLAUDE_SOURCES.has(payload.source)) {
    if (edit?.relativePath) return edit.relativePath
    return payload.detail || `Claude Code requests ${payload.permission} permission.`
  }
  if (payload.title) return payload.title
  if (payload.patterns?.length) return payload.patterns.join(', ')
  return `OpenCode requests ${payload.permission} permission.`
}

function requestPolicy(payload: CreatePayload, edit: FileEdit | null): { risk: PermissionRisk; network: boolean; ttlMs?: number } {
  if (CLAUDE_SOURCES.has(payload.source)) {
    return {
      risk: edit?.risk ?? classifyClaudeToolRisk(payload.permission),
      network: isClaudeNetworkTool(payload.permission),
      ...(payload.ttlSeconds !== undefined ? { ttlMs: payload.ttlSeconds * 1000 } : {}),
    }
  }
  return {
    risk: classifyPermissionRisk(payload.permission),
    network: isNetworkPermission(payload.permission),
  }
}

type FileEdit = ReturnType<typeof classifyClaudeFileEdit>

// Runs only when a Claude edit request is created (rate-limited), never on the event path.
function claudeFileEdit(payload: CreatePayload): FileEdit | null {
  if (!CLAUDE_SOURCES.has(payload.source) || !CLAUDE_FILE_EDIT_TOOLS.has(payload.permission)) return null
  return classifyClaudeFileEdit(payload.filePath, payload.cwd, path, safeRealpath)
}

function safeRealpath(value: string): string | null {
  try {
    return fs.realpathSync.native(value)
  } catch {
    return null
  }
}
