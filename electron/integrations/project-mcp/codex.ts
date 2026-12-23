import * as path from 'node:path'
import {
  SERVER_NAME,
  bridgeName,
  mismatch,
  nodeCommand,
  outcome,
  type ProjectConfigInput,
  type ProjectMcpClient,
  type ProjectMcpInstallOptions,
} from './client.ts'
import { tomlTableRange } from '../toml-table.ts'

const SECTION = `mcp_servers.${SERVER_NAME}`
const COMMENT = '# Agent Pets Presentation MCP'

function manualSnippet({ nodeExecutable, bridgePath }: ProjectMcpInstallOptions): string {
  return [
    COMMENT,
    `[${SECTION}]`,
    `command = ${JSON.stringify(nodeExecutable)}`,
    `args = [${JSON.stringify(bridgePath)}]`,
    '',
  ].join('\n')
}

const sectionRange = (lines: readonly string[]) => tomlTableRange(lines, 'mcp_servers', SERVER_NAME)

function readSection(content: string): string | null {
  const lines = content.split(/\r?\n/)
  const range = sectionRange(lines)
  return range ? lines.slice(range[0] + 1, range[1]).join('\n') : null
}

function withoutSection(content: string): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const lines = content.split(/\r?\n/)
  const range = sectionRange(lines)
  if (!range) return content
  let [start] = range
  if (start > 0 && lines[start - 1]!.trim() === COMMENT) start -= 1
  return lines.slice(0, start).concat(lines.slice(range[1])).join(eol)
}

function tomlValue(section: string, key: string): unknown {
  const pattern = new RegExp(`^\\s*${key}\\s*=\\s*(.+?)\\s*$`)
  const match = section.split(/\r?\n/).map(line => pattern.exec(line)).find(Boolean)
  if (!match) return undefined
  try { return JSON.parse(match[1]!) } catch { return undefined }
}

function isCurrent(section: string, options: ProjectMcpInstallOptions): boolean {
  return tomlValue(section, 'command') === options.nodeExecutable
    && JSON.stringify(tomlValue(section, 'args')) === JSON.stringify([options.bridgePath])
}

function looksLikeOurs(section: string): boolean {
  const keys = section.split(/\r?\n/)
    .map(line => /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line)?.[1])
    .filter((key): key is string => Boolean(key))
  if (keys.some(key => key !== 'command' && key !== 'args')) return false
  const args = tomlValue(section, 'args')
  return nodeCommand(tomlValue(section, 'command')) && Array.isArray(args) && args.length === 1 && bridgeName(args[0])
}

function inspect({ content, options }: ProjectConfigInput) {
  const section = readSection(content ?? '')
  if (section === null) return outcome('not_configured' as const, 'not_configured', 'Codex project MCP is not configured.')
  return isCurrent(section, options)
    ? outcome('already_configured' as const, 'already_configured', 'Codex project MCP is configured.')
    : mismatch(looksLikeOurs(section), manualSnippet(options))
}

export const codexMcpClient: ProjectMcpClient = {
  configFile: ['.codex', 'config.toml'],
  detect: (projectPath, userDirs, exists) => exists(path.join(projectPath, '.codex')) || exists(userDirs.codex.path),
  manualSnippet,
  inspect,
  install(input, updateStale) {
    let content = input.content ?? ''
    const updated = readSection(content) !== null
    if (updated) {
      const current = inspect(input)
      if (!(updateStale && current.status === 'stale')) return current
      content = withoutSection(content).replace(/(\r?\n)+$/, '\n')
    }
    const eol = content.includes('\r\n') ? '\r\n' : '\n'
    const block = manualSnippet(input.options).replace(/\n/g, eol)
    const separator = content.length > 0 && !content.endsWith('\n') ? eol : ''
    return {
      ...outcome('installed' as const, updated ? 'updated' : 'installed', updated ? 'Codex project MCP paths updated.' : 'Codex project MCP installed.'),
      content: `${content}${separator}${content.length > 0 ? eol : ''}${block}`,
    }
  },
  remove({ content, options }) {
    const section = content === null ? null : readSection(content)
    if (section === null) return outcome('already_absent', 'already_absent', 'Codex project MCP is not present.')
    if (!isCurrent(section, options) && !looksLikeOurs(section)) {
      return outcome('conflict', 'entry_changed', 'The Codex entry was changed, so it was not removed.')
    }
    return { ...outcome('removed' as const, 'removed', 'Agent Pets Codex MCP entry removed.'), content: withoutSection(content!) }
  },
}
