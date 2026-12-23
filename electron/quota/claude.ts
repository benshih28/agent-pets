import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { currentAgentConfigDirs } from '../agent-config-dirs.ts'
import { asRecord } from '#shared/utils/value-guards.ts'
import { CLAUDE_SIGN_IN_LAPSED, parseClaudeCliUsage, parseClaudeUsage } from './claude-parse.ts'
import { failedProvider, httpErrorKind, QuotaDisplayError } from './errors.ts'
import { cleanPlan, coercedFiniteNumber, nonEmptyString } from './fields.ts'
import { CLAUDE_USAGE_URL, MAX_RESPONSE_BYTES, requestJson } from './http.ts'
import type { QuotaProvider, QuotaWindow } from '#shared/types/quota.ts'
import type { QuotaProviderSource } from './service.ts'

const execFileAsync = promisify(execFile)

const CLAUDE_KEYCHAIN_SERVICE = 'Claude Code-credentials'
// Running the CLI lets it refresh (and rotate) its own login, which an expired Keychain token otherwise blocks;
// Agent Pets never refreshes or rewrites that login.
const CLAUDE_USAGE_ARGS = [
  '-p', '/usage', '--output-format', 'json',
  '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence',
]
const CLAUDE_CLI_TIMEOUT_MS = 30_000
const CLAUDE_CLI_BLOCKED_ENV = new Set([
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BETAS',
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_EXTRA_BODY',
])
class ClaudeCliUnavailable extends Error {}

interface ClaudeCredential {
  root: Record<string, unknown>
  accessToken: string
  expiresAt?: number
  source: 'environment' | 'keychain' | 'file'
}

async function findClaudeKeychainAccount(): Promise<string | undefined> {
  if (process.platform !== 'darwin') return undefined
  try {
    const { stdout } = await execFileAsync('/usr/bin/security', [
      'find-generic-password', '-s', CLAUDE_KEYCHAIN_SERVICE,
    ], { timeout: 5_000, maxBuffer: 1024 * 1024 })
    for (const line of stdout.split(/\r?\n/)) {
      const match = line.trimStart().match(/^"acct"[^=]*=(.+)$/)
      const raw = match?.[1]?.trim()
      if (raw && !raw.startsWith('0x')) {
        const account = raw.replace(/^"|"$/g, '')
        if (account && account !== '<NULL>') return account
      }
    }
  } catch {}
  return undefined
}

async function readClaudeKeychain(account?: string): Promise<string | undefined> {
  if (process.platform !== 'darwin') return undefined
  try {
    const args = ['find-generic-password', '-s', CLAUDE_KEYCHAIN_SERVICE]
    if (account) args.push('-a', account)
    args.push('-w')
    const { stdout } = await execFileAsync('/usr/bin/security', args, {
      timeout: 5_000,
      maxBuffer: MAX_RESPONSE_BYTES,
    })
    return nonEmptyString(stdout)
  } catch {
    return undefined
  }
}

function parseClaudeCredential(
  raw: string,
  source: ClaudeCredential['source'],
): ClaudeCredential {
  const root = asRecord(JSON.parse(raw))
  const oauth = asRecord(root?.claudeAiOauth)
  const accessToken = nonEmptyString(oauth?.accessToken)
  if (!root || !oauth || !accessToken) throw new QuotaDisplayError('not-signed-in', 'Claude OAuth credentials are unavailable.')
  return {
    root,
    accessToken,
    expiresAt: coercedFiniteNumber(oauth.expiresAt),
    source,
  }
}

async function loadClaudeCredential(): Promise<ClaudeCredential> {
  const environmentToken = nonEmptyString(process.env.CLAUDE_CODE_OAUTH_TOKEN)
  if (environmentToken) {
    return { root: {}, accessToken: environmentToken, source: 'environment' }
  }

  if (process.platform === 'darwin') {
    const raw = await readClaudeKeychain(await findClaudeKeychainAccount())
    if (raw) return parseClaudeCredential(raw, 'keychain')
  }

  const filePath = path.join(currentAgentConfigDirs().claude.path, '.credentials.json')
  try {
    return parseClaudeCredential(fs.readFileSync(filePath, 'utf8'), 'file')
  } catch {
    throw new QuotaDisplayError('not-signed-in', 'No existing Claude Code subscription session was found. Agent Pets never asks for credentials.')
  }
}

function claudeBinaryCandidates(): string[] {
  const home = os.homedir()
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude'
  const directories = [
    ...(process.env.PATH ?? '').split(path.delimiter),
    // A GUI launch does not inherit the login shell's PATH, so also look where the installers put the command.
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    // 搬了 CLAUDE_CONFIG_DIR 後，local 安裝可能在新目錄。
    path.join(currentAgentConfigDirs().claude.path, 'local'),
    ...(process.platform === 'win32'
      ? []
      : ['/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.npm-global', 'bin'), path.join(home, '.bun', 'bin')]),
  ]
  // Relative PATH entries would resolve against the working directory.
  return [...new Set(directories.filter((directory) => path.isAbsolute(directory)))]
    .map((directory) => path.join(directory, name))
}

function findClaudeBinary(): string | undefined {
  for (const candidate of claudeBinaryCandidates()) {
    try {
      if (!fs.statSync(candidate).isFile()) continue
      if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {}
  }
  return undefined
}

function claudeCliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!CLAUDE_CLI_BLOCKED_ENV.has(key)) env[key] = value
  }
  // login shell 查到的 CLAUDE_CONFIG_DIR 不在 process.env 裡；明確帶上，CLI 才會讀同一份登入。
  const claudeDir = currentAgentConfigDirs().claude
  if (claudeDir.source === 'env') env.CLAUDE_CONFIG_DIR = claudeDir.path
  return { ...env, DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1' }
}

function runClaudeCliUsage(binary: string): Promise<string> {
  // An empty working directory keeps project settings and memory out of the run.
  const workDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pets-claude-'))
  return new Promise<string>((resolvePromise, reject) => {
    const child = execFile(binary, CLAUDE_USAGE_ARGS, {
      cwd: workDirectory,
      env: claudeCliEnv(),
      timeout: CLAUDE_CLI_TIMEOUT_MS,
      maxBuffer: MAX_RESPONSE_BYTES,
      windowsHide: true,
    }, (error, stdout) => {
      // A failed run can still print its JSON result with is_error set.
      if (error && !stdout) reject(new ClaudeCliUnavailable())
      else resolvePromise(String(stdout))
    })
    child.stdin?.end()
  }).finally(() => {
    try { fs.rmSync(workDirectory, { recursive: true, force: true }) } catch {}
  })
}

async function readClaudeCliUsage(binary: string, now: () => number): Promise<QuotaWindow[]> {
  const stdout = await runClaudeCliUsage(binary)
  let result: Record<string, unknown> | null = null
  try {
    result = asRecord(JSON.parse(stdout))
  } catch {}
  const text = nonEmptyString(result?.result) ?? stdout
  if (result?.is_error === true) {
    if (CLAUDE_SIGN_IN_LAPSED.test(text)) {
      throw new QuotaDisplayError('expired', 'The existing Claude Code session expired. Re-authenticate in Claude Code.')
    }
    throw new ClaudeCliUnavailable()
  }
  return parseClaudeCliUsage(text, now())
}

async function claudePlan(): Promise<string | undefined> {
  try {
    const oauth = asRecord((await loadClaudeCredential()).root.claudeAiOauth)
    return cleanPlan(oauth?.subscriptionType ?? oauth?.rateLimitTier)
  } catch {
    return undefined
  }
}

async function claudeUserAgent(binary: string | undefined): Promise<string> {
  if (binary) {
    try {
      const { stdout } = await execFileAsync(binary, ['--version'], { timeout: 3_000, windowsHide: true })
      const version = stdout.trim().split(/\s+/)[0]
      if (version) return `claude-code/${version}`
    } catch {}
  }
  return 'claude-code/2.1.0'
}

async function fetchClaudeApiQuota(binary: string | undefined, now: () => number): Promise<QuotaProvider> {
  const credential = await loadClaudeCredential()
  // Only Claude Code refreshes its own login: a refresh here would rotate the
  // refresh token out from under the CLI.
  if (credential.expiresAt && credential.expiresAt <= now()) {
    throw new QuotaDisplayError('expired', 'The existing Claude Code session expired. Re-authenticate in Claude Code.')
  }
  const { status, body } = await requestJson(CLAUDE_USAGE_URL, {
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${credential.accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'user-agent': await claudeUserAgent(binary),
    },
  })
  if (status === 401) throw new QuotaDisplayError('expired', 'The existing Claude Code session expired. Re-authenticate in Claude Code.')
  if (status === 403) throw new QuotaDisplayError('expired', 'The existing Claude Code session cannot access quota. Re-authenticate in Claude Code.')
  if (status === 429) throw new QuotaDisplayError('rate-limited', 'Claude quota is rate limited. Wait a minute and retry.')
  if (status < 200 || status >= 300) throw new QuotaDisplayError(httpErrorKind(status), `Claude usage request failed (${status}).`)
  const windows = parseClaudeUsage(body)
  if (windows.length === 0) throw new QuotaDisplayError('unavailable', 'Claude returned no quota windows.')
  const oauth = asRecord(credential.root.claudeAiOauth)
  return {
    id: 'claude',
    name: 'Claude Code',
    plan: cleanPlan(oauth?.subscriptionType ?? oauth?.rateLimitTier),
    windows,
  }
}

async function fetchClaudeQuota(now: () => number): Promise<QuotaProvider> {
  try {
    const binary = findClaudeBinary()
    if (binary) {
      try {
        const windows = await readClaudeCliUsage(binary, now)
        if (windows.length > 0) return { id: 'claude', name: 'Claude Code', plan: await claudePlan(), windows }
      } catch (error) {
        if (!(error instanceof ClaudeCliUnavailable)) throw error
      }
    }
    return await fetchClaudeApiQuota(binary, now)
  } catch (error) {
    return failedProvider('claude', 'Claude Code', error, 'Could not load Claude usage.')
  }
}

export const CLAUDE_QUOTA_SOURCE: QuotaProviderSource = { fetch: fetchClaudeQuota }
