import { DAY_MS } from '#shared/utils/time.ts'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { currentAgentConfigDirs } from '../agent-config-dirs.ts'
import { writeFileAtomicSync } from '../storage/atomic-file-write.ts'
import { asRecord } from '#shared/utils/value-guards.ts'
import { failedProvider, httpErrorKind, QuotaDisplayError } from './errors.ts'
import { clampedUsage, cleanPlan, coercedFiniteNumber, displayString, MAX_WINDOWS_PER_PROVIDER, nonEmptyString } from './fields.ts'
import { CODEX_REFRESH_URL, CODEX_USAGE_URL, requestJson } from './http.ts'
import type { QuotaProvider, QuotaWindow } from '#shared/types/quota.ts'
import type { QuotaProviderSource } from './service.ts'

const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
let tempSequence = 0

function atomicWriteJson(filePath: string, value: Record<string, unknown>): void {
  const temporaryPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.agent-pets-${process.pid}-${tempSequence++}.tmp`,
  )
  writeFileAtomicSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { temporaryPath, mode: 0o600, fsync: true })
}

function codexAuthPath(): string {
  return path.join(currentAgentConfigDirs().codex.path, 'auth.json')
}

function loadCodexCredential(): {
  filePath: string
  root: Record<string, unknown>
  accessToken: string
  refreshToken?: string
  accountId?: string
} {
  const filePath = codexAuthPath()
  let root: Record<string, unknown>
  try {
    root = asRecord(JSON.parse(fs.readFileSync(filePath, 'utf8'))) ?? {}
  } catch {
    throw new QuotaDisplayError('not-signed-in', 'No existing Codex CLI subscription session was found. Agent Pets never asks for credentials.')
  }
  if (nonEmptyString(root.OPENAI_API_KEY)) {
    throw new QuotaDisplayError('not-signed-in', 'Codex CLI is using API-key mode; subscription quota requires an existing Codex CLI subscription session.')
  }
  const tokens = asRecord(root.tokens)
  const accessToken = nonEmptyString(tokens?.access_token ?? tokens?.accessToken)
  if (!tokens || !accessToken) {
    throw new QuotaDisplayError('not-signed-in', 'The existing Codex CLI subscription session is unavailable. Agent Pets never asks for credentials.')
  }
  return {
    filePath,
    root,
    accessToken,
    refreshToken: nonEmptyString(tokens.refresh_token ?? tokens.refreshToken),
    accountId: nonEmptyString(tokens.account_id ?? tokens.accountId),
  }
}

function codexNeedsRefresh(root: Record<string, unknown>, now: number): boolean {
  const lastRefresh = Date.parse(String(root.last_refresh ?? ''))
  return !Number.isFinite(lastRefresh) || now - lastRefresh > 8 * DAY_MS
}

async function refreshCodexCredential(
  credential: ReturnType<typeof loadCodexCredential>,
  now: () => number,
): Promise<ReturnType<typeof loadCodexCredential>> {
  if (!credential.refreshToken) return credential
  const { status, body } = await requestJson(CODEX_REFRESH_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_id: CODEX_CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: credential.refreshToken,
      scope: 'openid profile email',
    }),
  })
  if (status < 200 || status >= 300) {
    throw new QuotaDisplayError('expired', 'The existing Codex CLI session expired. Re-authenticate in Codex CLI.')
  }
  const accessToken = nonEmptyString(body.access_token ?? body.accessToken)
  if (!accessToken) throw new QuotaDisplayError('unavailable', 'Codex refresh response did not contain an access token.')

  // Do not overwrite a login that changed while the refresh request was in flight.
  const current = loadCodexCredential()
  if (current.accessToken !== credential.accessToken) return current
  const currentTokens = asRecord(current.root.tokens) ?? {}
  const nextRoot = {
    ...current.root,
    last_refresh: new Date(now()).toISOString(),
    tokens: {
      ...currentTokens,
      access_token: accessToken,
      refresh_token: nonEmptyString(body.refresh_token ?? body.refreshToken) || credential.refreshToken,
      id_token: nonEmptyString(body.id_token ?? body.idToken) || currentTokens.id_token,
    },
  }
  atomicWriteJson(credential.filePath, nextRoot)
  return loadCodexCredential()
}

function mapCodexWindow(id: string, raw: unknown, fallbackLabel?: string): QuotaWindow | null {
  const window = asRecord(raw)
  const usage = clampedUsage(window?.used_percent)
  if (!window || usage === null) return null
  const duration = coercedFiniteNumber(window.limit_window_seconds)
  const label = displayString(
    fallbackLabel,
    duration === 18_000 ? 'Session' : duration === 604_800 ? 'Weekly' : 'Usage',
  )
  const resetSeconds = coercedFiniteNumber(window.reset_at)
  return {
    id,
    label,
    ...usage,
    ...(resetSeconds !== undefined && resetSeconds > 0
      ? { resetsAt: new Date(resetSeconds * 1000).toISOString() }
      : {}),
    ...(duration !== undefined && duration >= 60 ? { windowMinutes: Math.round(duration / 60) } : {}),
  }
}

export function parseCodexUsage(body: Record<string, unknown>): Pick<QuotaProvider, 'plan' | 'windows'> {
  const windows: QuotaWindow[] = []
  const rateLimit = asRecord(body.rate_limit)
  const mainWindows = [rateLimit?.primary_window, rateLimit?.secondary_window]
    .map((window, index) => mapCodexWindow(`main-${index}`, window))
    .filter((window): window is QuotaWindow => window !== null)
    .sort((a, b) => (a.label === 'Session' ? -1 : b.label === 'Session' ? 1 : 0))
  windows.push(...mainWindows)

  if (Array.isArray(body.additional_rate_limits)) {
    for (let entryIndex = 0; entryIndex < body.additional_rate_limits.length; entryIndex += 1) {
      if (windows.length >= MAX_WINDOWS_PER_PROVIDER) break
      const entry: unknown = body.additional_rate_limits[entryIndex]
      const additional = asRecord(entry)
      const additionalRate = asRecord(additional?.rate_limit)
      const label = displayString(additional?.limit_name ?? additional?.metered_feature, 'Additional')
      for (const [slot, raw] of [
        ['primary', additionalRate?.primary_window],
        ['secondary', additionalRate?.secondary_window],
      ] as const) {
        if (windows.length >= MAX_WINDOWS_PER_PROVIDER) break
        const mapped = mapCodexWindow(`additional-${entryIndex}-${slot}`, raw, label)
        if (mapped) windows.push(mapped)
      }
    }
  }
  return { plan: cleanPlan(body.plan_type), windows: windows.slice(0, MAX_WINDOWS_PER_PROVIDER) }
}

async function fetchCodexQuota(now: () => number): Promise<QuotaProvider> {
  try {
    let credential = loadCodexCredential()
    if (codexNeedsRefresh(credential.root, now()) && credential.refreshToken) {
      credential = await refreshCodexCredential(credential, now)
    }
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${credential.accessToken}`,
      'user-agent': 'Agent Pets',
    }
    if (credential.accountId) headers['ChatGPT-Account-Id'] = credential.accountId
    const { status, body } = await requestJson(CODEX_USAGE_URL, { headers })
    if (status === 401 || status === 403) {
      throw new QuotaDisplayError('expired', 'The existing Codex CLI session expired. Re-authenticate in Codex CLI.')
    }
    if (status < 200 || status >= 300) throw new QuotaDisplayError(httpErrorKind(status), `Codex usage request failed (${status}).`)
    const parsed = parseCodexUsage(body)
    if (parsed.windows.length === 0) throw new QuotaDisplayError('unavailable', 'Codex returned no quota windows.')
    return { id: 'codex', name: 'Codex', ...parsed }
  } catch (error) {
    return failedProvider('codex', 'Codex', error, 'Could not load Codex usage.')
  }
}

export const CODEX_QUOTA_SOURCE: QuotaProviderSource = { fetch: fetchCodexQuota }
