import { isRecord } from '#shared/utils/value-guards.ts'
import {
  ProjectMcpConfigError,
  SERVER_NAME,
  mismatch,
  outcome,
  type ProjectConfigInput,
  type ProjectMcpClient,
  type ProjectMcpInstallOptions,
} from './client.ts'

type JsonRecord = Record<string, unknown>

export interface JsonClientSpec {
  name: string
  configFile: ProjectMcpClient['configFile']
  detect: ProjectMcpClient['detect']
  /** 放 server 清單的頂層鍵。 */
  parentKey: string
  entry(options: ProjectMcpInstallOptions): JsonRecord
  /** The shape Agent Pets writes but with other paths: our own entry gone stale, not something the user wrote. */
  looksLikeOurs(entry: JsonRecord): boolean
  /** 舊版寫在 `<parentKey>.<key>` 底下的格式。 */
  legacy?: { key: string, entry(options: ProjectMcpInstallOptions): JsonRecord }
}

function stripJsonc(text: string): string {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (inString) {
      out += ch
      if (ch === '\\') { out += text[i + 1] ?? ''; i += 1 } else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; out += ch; continue }
    if (ch === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i += 1; out += '\n'; continue }
    if (ch === '/' && text[i + 1] === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1; i += 1; continue }
    out += ch
  }
  return out.replace(/,(\s*[}\]])/g, '$1')
}

function parseRoot({ filePath, content }: ProjectConfigInput, snippet: string): JsonRecord {
  if (content === null || content.trim() === '') return {}
  const text = content.replace(/^\uFEFF/, '')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    let isJsonc = false
    try { JSON.parse(stripJsonc(text)); isJsonc = true } catch { /* genuinely invalid */ }
    throw new ProjectMcpConfigError(
      isJsonc ? 'jsonc' : 'invalid_json',
      isJsonc
        ? `Configuration contains comments or trailing commas (JSONC) and was not changed: ${filePath}`
        : `Configuration is not valid JSON: ${filePath}`,
      snippet,
    )
  }
  if (!isRecord(parsed)) {
    throw new ProjectMcpConfigError('root_not_object', `Configuration root must be an object: ${filePath}`, snippet)
  }
  return parsed
}

// Keeps the file's own indentation and line endings so an edit only adds our entry.
function serializeLike(root: JsonRecord, original: string | null): string {
  let indent: string | number = 2
  let eol = '\n'
  if (original) {
    eol = original.includes('\r\n') ? '\r\n' : '\n'
    const match = /^[ \t]+(?=")/m.exec(original)
    if (match) indent = match[0].startsWith('\t') ? '\t' : match[0].length
  }
  const body = JSON.stringify(root, null, indent)
  return `${eol === '\r\n' ? body.replace(/\n/g, '\r\n') : body}${eol}`
}

function sameStdioServer(existing: unknown, expected: JsonRecord): boolean {
  if (!isRecord(existing)) return false
  const existingKeys = Object.keys(existing).sort()
  const expectedKeys = Object.keys(expected).sort()
  if (existingKeys.length !== expectedKeys.length || existingKeys.some((key, index) => key !== expectedKeys[index])) {
    return false
  }
  const commandsMatch = Array.isArray(existing.command) || Array.isArray(expected.command)
    ? JSON.stringify(existing.command) === JSON.stringify(expected.command)
    : existing.command === expected.command
  if (!commandsMatch) return false
  if (JSON.stringify(existing.args) !== JSON.stringify(expected.args)) return false
  return existing.type === expected.type
}

export function jsonMcpClient(spec: JsonClientSpec): ProjectMcpClient {
  const { name, parentKey, legacy } = spec

  const manualSnippet = (options: ProjectMcpInstallOptions) =>
    `${JSON.stringify({ [parentKey]: { [SERVER_NAME]: spec.entry(options) } }, null, 2)}\n`
  const looksLikeOurs = (entry: unknown) => isRecord(entry) && spec.looksLikeOurs(entry)
  const configured = () => outcome('already_configured' as const, 'already_configured', `${name} project MCP is configured.`)
  const legacyParent = (parent: unknown): JsonRecord | null => {
    const nested = legacy && isRecord(parent) ? parent[legacy.key] : undefined
    return isRecord(nested) ? nested : null
  }

  return {
    configFile: spec.configFile,
    detect: spec.detect,
    manualSnippet,

    inspect(input) {
      const snippet = manualSnippet(input.options)
      const parent = parseRoot(input, snippet)[parentKey]
      if (isRecord(parent) && parent[SERVER_NAME] !== undefined) {
        return sameStdioServer(parent[SERVER_NAME], spec.entry(input.options))
          ? configured()
          : mismatch(looksLikeOurs(parent[SERVER_NAME]), snippet)
      }
      const old = legacyParent(parent)?.[SERVER_NAME]
      if (old === undefined) return outcome('not_configured', 'not_configured', `${name} project MCP is not configured.`)
      return sameStdioServer(old, legacy!.entry(input.options))
        ? outcome('conflict', 'legacy_format', `${name} project MCP uses the legacy format; set it up again to migrate.`, snippet)
        : mismatch(false, snippet)
    },

    install(input, updateStale) {
      const snippet = manualSnippet(input.options)
      const notObject = (key: string) =>
        outcome('conflict' as const, 'servers_not_object', `The ${key} value is not an object; the file was left unchanged.`, snippet)
      const root = parseRoot(input, snippet)
      if (root[parentKey] === undefined) root[parentKey] = {}
      const parent = root[parentKey]
      if (!isRecord(parent)) return notObject(parentKey)
      const expected = spec.entry(input.options)
      let updated = false
      if (parent[SERVER_NAME] !== undefined) {
        if (sameStdioServer(parent[SERVER_NAME], expected)) return configured()
        const stale = looksLikeOurs(parent[SERVER_NAME])
        if (!(stale && updateStale)) return mismatch(stale, snippet)
        updated = true
      }
      if (legacy && parent[legacy.key] !== undefined) {
        const old = parent[legacy.key]
        if (!isRecord(old)) return notObject(`${parentKey}.${legacy.key}`)
        if (old[SERVER_NAME] !== undefined) {
          if (!sameStdioServer(old[SERVER_NAME], legacy.entry(input.options))) return mismatch(false, snippet)
          delete old[SERVER_NAME]
          if (Object.keys(old).length === 0) delete parent[legacy.key]
        }
      }
      parent[SERVER_NAME] = expected
      return {
        ...outcome('installed' as const, updated ? 'updated' : 'installed', updated ? `${name} project MCP paths updated.` : `${name} project MCP installed.`),
        content: serializeLike(root, input.content),
      }
    },

    remove(input) {
      const absent = () => outcome('already_absent' as const, 'already_absent', 'Project MCP is not present.')
      if (input.content === null) return absent()
      const root = parseRoot(input, manualSnippet(input.options))
      const parent = root[parentKey]
      const changed = () => outcome('conflict' as const, 'entry_changed', 'The entry was changed, so it was not removed.')
      const removed = () => ({
        ...outcome('removed' as const, 'removed', 'Agent Pets project MCP entry removed.'),
        content: serializeLike(root, input.content),
      })
      if (isRecord(parent) && parent[SERVER_NAME] !== undefined) {
        if (!sameStdioServer(parent[SERVER_NAME], spec.entry(input.options)) && !looksLikeOurs(parent[SERVER_NAME])) return changed()
        delete parent[SERVER_NAME]
        return removed()
      }
      const old = legacyParent(parent)
      if (!old || old[SERVER_NAME] === undefined) return absent()
      if (!sameStdioServer(old[SERVER_NAME], legacy!.entry(input.options))) return changed()
      delete old[SERVER_NAME]
      if (Object.keys(old).length === 0) delete (parent as JsonRecord)[legacy!.key]
      return removed()
    },
  }
}
