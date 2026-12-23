import * as fs from 'node:fs'
import * as path from 'node:path'

const pathWin32 = path.win32
import { execFile, execFileSync } from 'node:child_process'
import semver from 'semver'
import { NODE_RANGE } from '#shared/utils/node-requirement.ts'

// GUI apps launched from Finder/Dock get a minimal PATH, so a bare "node" silently fails.
// The non-interactive shell is tried first so rc-file prompts cannot hang us.
const CACHE_TTL_MS = 10 * 60 * 1000
const SHELL_TIMEOUT_MS = 2_000
const VERSION_TIMEOUT_MS = 10_000

export class NodeNotFoundError extends Error {
  constructor() {
    super('Node.js was not found. Install Node.js and try again.')
    this.name = 'NodeNotFoundError'
  }
}

export class NodeUnsupportedError extends Error {
  readonly version: string | null
  constructor(version: string | null) {
    super(`Node.js ${version ?? ''} does not satisfy ${NODE_RANGE}.`.replace('  ', ' '))
    this.name = 'NodeUnsupportedError'
    this.version = version
  }
}

export interface NodeInfo {
  path: string
  version: string | null
  /** False when the version is unknown or does not satisfy engines.node. */
  supported: boolean
}

export interface NodeResolverDeps {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  exists(target: string): boolean
  runSync(file: string, args: string[], timeoutMs: number): string
  run(file: string, args: string[], timeoutMs: number): Promise<string>
  now(): number
  cwd?(): string
}

export function defaultNodeResolverDeps(): NodeResolverDeps {
  return {
    platform: process.platform,
    env: process.env,
    exists: target => fs.existsSync(target),
    runSync: (file, args, timeout) => execFileSync(file, args, { encoding: 'utf-8', timeout, stdio: ['ignore', 'pipe', 'ignore'] }),
    run: (file, args, timeout) => new Promise((resolve, reject) => {
      execFile(file, args, { encoding: 'utf-8', timeout }, (error, stdout) => (error ? reject(error) : resolve(stdout)))
    }),
    cwd: () => process.cwd(),
    now: () => Date.now(),
  }
}

/** The one place a Node version is judged. An unknown version is not supported. */
export function isSupportedNode(version: string | null): boolean {
  const clean = version ? semver.clean(version) : null
  return clean !== null && semver.satisfies(clean, NODE_RANGE)
}

function windowsCandidates(env: NodeJS.ProcessEnv): string[] {
  const path = pathWin32
  return [
    env.ProgramFiles ? path.join(env.ProgramFiles, 'nodejs', 'node.exe') : '',
    env['ProgramFiles(x86)'] ? path.join(env['ProgramFiles(x86)'], 'nodejs', 'node.exe') : '',
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe') : '',
  ].filter(Boolean)
}

const POSIX_CANDIDATES = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']

function lastLine(output: string): string | null {
  const line = output.split(/\r?\n/).map(entry => entry.trim()).filter(Boolean).pop()
  return line ?? null
}

export function createNodeResolver(deps: NodeResolverDeps = defaultNodeResolverDeps()) {
  let cached: { info: NodeInfo, at: number } | null = null

  const fresh = (): NodeInfo | null => {
    if (!cached) return null
    if (deps.now() - cached.at > CACHE_TTL_MS || !deps.exists(cached.info.path)) {
      cached = null
      return null
    }
    return cached.info
  }

  const remember = (nodePath: string, version: string | null): NodeInfo => {
    const info: NodeInfo = { path: nodePath, version, supported: isSupportedNode(version) }
    cached = { info, at: deps.now() }
    return info
  }

  const shellInvocations = (): Array<[string, string[]]> => deps.platform === 'win32' ? [] : ['-lc', '-ilc'].map(flags => [deps.env.SHELL || '/bin/zsh', [flags, 'command -v node']])

  const isUntrustedWindowsLocation = (candidate: string): boolean => {
    const normalize = (value: string) => pathWin32.normalize(value).replace(/[\\/]+$/, '').toLowerCase()
    const directory = normalize(pathWin32.dirname(candidate))
    let working = ''
    try { working = deps.cwd ? deps.cwd() : process.cwd() } catch { /* unknown cwd */ }
    if (working && directory === normalize(working)) return true
    return /(^|\\)(downloads|temp|tmp)(\\|$)/.test(directory)
  }

  const usable = (candidate: string): boolean => (deps.platform === 'win32'
    ? pathWin32.isAbsolute(candidate) && !isUntrustedWindowsLocation(candidate)
    : path.posix.isAbsolute(candidate)) && deps.exists(candidate)

  // Windows 的 GUI app 拿得到完整 PATH，直接看檔案就好；問 where.exe 會在電腦忙時逾時，改用到別的 Node。
  const knownLocation = (): string | null => (deps.platform === 'win32'
    ? [
        ...(deps.env.PATH ?? '').split(';').map(entry => entry.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean).map(entry => pathWin32.join(entry, 'node.exe')),
        ...windowsCandidates(deps.env),
      ]
    : POSIX_CANDIDATES).find(usable) ?? null

  const pickFromOutput = (output: string): string | null => {
    const candidate = lastLine(output)
    return candidate && usable(candidate) ? candidate : null
  }

  const versionSync = (nodePath: string): string | null => {
    try { return lastLine(deps.runSync(nodePath, ['--version'], VERSION_TIMEOUT_MS)) } catch { return null }
  }

  const version = async (nodePath: string): Promise<string | null> => {
    try { return lastLine(await deps.run(nodePath, ['--version'], VERSION_TIMEOUT_MS)) } catch { return null }
  }

  return {
    peek(): NodeInfo | null {
      return fresh()
    },

    resolveSync(): NodeInfo | null {
      const hit = fresh()
      if (hit) return hit
      for (const [file, args] of shellInvocations()) {
        try {
          const found = pickFromOutput(deps.runSync(file, args, SHELL_TIMEOUT_MS))
          if (found) return remember(found, versionSync(found))
        } catch { /* try the next strategy */ }
      }
      const known = knownLocation()
      return known ? remember(known, versionSync(known)) : null
    },

    async inspect(nodePath: string): Promise<NodeInfo> {
      const found = await version(nodePath)
      return { path: nodePath, version: found, supported: isSupportedNode(found) }
    },

    inspectSync(nodePath: string): NodeInfo {
      const version = versionSync(nodePath)
      return { path: nodePath, version, supported: isSupportedNode(version) }
    },

    async resolve(): Promise<NodeInfo | null> {
      const hit = fresh()
      // 不能用的結果要重找：上次可能是 shell 逾時才退到別的 Node，使用者也可能剛裝好新版。
      if (hit?.supported) return hit
      let found: string | null = null
      for (const [file, args] of shellInvocations()) {
        try {
          found = pickFromOutput(await deps.run(file, args, SHELL_TIMEOUT_MS))
          if (found) break
        } catch { /* try the next strategy */ }
      }
      found ??= knownLocation()
      if (!found) return null
      return remember(found, await version(found))
    },

    invalidate(): void {
      cached = null
    },
  }
}

export type NodeResolver = ReturnType<typeof createNodeResolver>
