import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { createNodeResolver, NodeNotFoundError, NodeUnsupportedError, type NodeInfo } from '../node-resolver.ts'
import { setupEnvironment } from '../setup-environment.ts'
import { nodeExecutableFromHookWrapper } from '../hook-command-line.ts'
import { hookWrapperPath } from './paths.ts'

const nodeResolver = createNodeResolver()

// May return a bare "node": only for read-only callers (e.g. listing project MCP); writes use requireNodeBin().
export function resolveNodeBin(): string {
  return nodeResolver.peek()?.path ?? nodeResolver.resolveSync()?.path ?? 'node'
}

export function inspectNodeBin(nodePath: string): Promise<NodeInfo> {
  return nodeResolver.inspect(nodePath)
}

// The Node a configured hook actually runs: on Windows the hook points at the wrapper, which holds the Node path.
export async function hookNodeExecutable(executable: string): Promise<string | null> {
  if (path.resolve(executable).toLowerCase() !== hookWrapperPath().toLowerCase()) return executable
  try { return nodeExecutableFromHookWrapper(await fsp.readFile(executable, 'utf-8')) } catch { return null }
}

function assertSupported(info: NodeInfo | null): NodeInfo {
  if (!info) throw new NodeNotFoundError()
  if (!info.supported) throw new NodeUnsupportedError(info.version)
  return info
}

export async function prepareNodeForInstall(): Promise<NodeInfo> {
  const fixed = setupEnvironment().nodePath?.()
  return assertSupported(fixed ? await nodeResolver.inspect(fixed) : await nodeResolver.resolve())
}

// The Node path written into hooks and MCP bridges; meets engines.node unless `strict` is false (automatic startup refresh).
export function requireNodeBin(strict = true): string {
  const fixed = setupEnvironment().nodePath?.()
  if (fixed && !strict) return fixed
  const info = fixed ? nodeResolver.inspectSync(fixed) : nodeResolver.peek() ?? nodeResolver.resolveSync()
  return (strict ? assertSupported(info) : info ?? assertSupported(null)).path
}

/** 找不到時回傳空字串：自動修復寧可不動，也不寫入猜測的路徑。 */
export async function findNodeBin(): Promise<string> {
  return (nodeResolver.peek() ?? await nodeResolver.resolve())?.path ?? ''
}
