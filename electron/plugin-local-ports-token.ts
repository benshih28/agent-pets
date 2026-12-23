import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const LOCAL_PORT_TOKEN_TTL_MS = 30_000
const TOKEN_MAX_LENGTH = 256
const BASE64URL = /^[A-Za-z0-9_-]+$/

export interface LocalPortTokenClaim {
  pid: number | null
  port: number
  startedAt: number | null
}

export type LocalPortTokenVerification =
  | { ok: true; claim: LocalPortTokenClaim }
  | { ok: false; error: 'invalid_request' | 'entry_stale' }

export interface LocalPortTokenSigner {
  sign(pluginId: string, claim: LocalPortTokenClaim, issuedAt: number): string
  verify(pluginId: string, token: unknown, now: number): LocalPortTokenVerification
  /** 已發給這個插件的 token 全部失效。 */
  revoke(pluginId: string): void
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function isSafeIntegerOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
}

function parsePayload(payload: string): { issuedAt: number; claim: LocalPortTokenClaim } | null {
  if (!BASE64URL.test(payload)) return null
  let parsed: unknown
  try { parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) } catch { return null }
  if (!Array.isArray(parsed) || parsed.length !== 4) return null
  const [issuedAt, pid, port, startedAt] = parsed as unknown[]
  if (typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt) || issuedAt < 0
    || !isSafeIntegerOrNull(pid) || !isSafeIntegerOrNull(startedAt)
    || typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65_535) return null
  return { issuedAt, claim: { pid, port, startedAt } }
}

// 金鑰只存在記憶體、每次啟動重新產生，所以 token 不能跨重啟。
export function createLocalPortTokenSigner(key: Buffer = randomBytes(32)): LocalPortTokenSigner {
  const revoked = new Map<string, number>()
  function mac(pluginId: string, claim: LocalPortTokenClaim, issuedAt: number): Buffer {
    return createHmac('sha256', key).update(JSON.stringify([pluginId, revoked.get(pluginId) ?? 0, claim.pid, claim.port, claim.startedAt, issuedAt])).digest()
  }
  return {
    revoke(pluginId) { revoked.set(pluginId, (revoked.get(pluginId) ?? 0) + 1) },
    sign(pluginId, claim, issuedAt) {
      return `${encode([issuedAt, claim.pid, claim.port, claim.startedAt])}.${mac(pluginId, claim, issuedAt).toString('base64url')}`
    },
    verify(pluginId, token, now) {
      if (typeof token !== 'string' || token.length > TOKEN_MAX_LENGTH) return { ok: false, error: 'invalid_request' }
      const parts = token.split('.')
      if (parts.length !== 2 || !BASE64URL.test(parts[1]!)) return { ok: false, error: 'invalid_request' }
      const payload = parsePayload(parts[0]!)
      if (!payload || encode([payload.issuedAt, payload.claim.pid, payload.claim.port, payload.claim.startedAt]) !== parts[0]) {
        return { ok: false, error: 'invalid_request' }
      }
      const supplied = Buffer.from(parts[1]!, 'base64url')
      const expected = mac(pluginId, payload.claim, payload.issuedAt)
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return { ok: false, error: 'entry_stale' }
      const age = now - payload.issuedAt
      if (age < 0 || age > LOCAL_PORT_TOKEN_TTL_MS) return { ok: false, error: 'entry_stale' }
      return { ok: true, claim: payload.claim }
    },
  }
}
