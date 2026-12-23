import { asRecord } from '#shared/utils/value-guards.ts'
import { QuotaDisplayError } from './errors.ts'

export const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
export const CODEX_REFRESH_URL = 'https://auth.openai.com/oauth/token'
export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const REQUEST_TIMEOUT_MS = 15_000
export const MAX_RESPONSE_BYTES = 1024 * 1024
const ALLOWED_ENDPOINTS = new Set([
  CODEX_USAGE_URL,
  CODEX_REFRESH_URL,
  CLAUDE_USAGE_URL,
])

async function readLimitedResponse(response: Response): Promise<string> {
  const declaredLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    throw new QuotaDisplayError('unavailable', 'The quota service returned an unexpectedly large response.')
  }
  if (!response.body) return ''

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel()
      throw new QuotaDisplayError('unavailable', 'The quota service returned an unexpectedly large response.')
    }
    chunks.push(value)
  }
  const joined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(joined)
}

export async function requestJson(
  url: string,
  init: RequestInit,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!ALLOWED_ENDPOINTS.has(url) || new URL(url).protocol !== 'https:') {
    throw new QuotaDisplayError('unavailable', 'Refused an untrusted quota endpoint.')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      ...init,
      redirect: 'error',
      signal: controller.signal,
    })
    const text = await readLimitedResponse(response)
    let body: Record<string, unknown> = {}
    if (text) {
      try {
        body = asRecord(JSON.parse(text)) ?? {}
      } catch {
        if (response.ok) throw new QuotaDisplayError('unavailable', 'Usage response was not valid JSON.')
      }
    }
    return { status: response.status, body }
  } finally {
    clearTimeout(timer)
  }
}
