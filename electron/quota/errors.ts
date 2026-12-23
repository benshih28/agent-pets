import { translateBackendError } from '../i18n.ts'
import type { QuotaErrorKind, QuotaProvider } from '#shared/types/quota.ts'

/** 分類在丟出當下就決定；訊息只給人看，改文案不影響重試間隔與畫面。 */
export class QuotaDisplayError extends Error {
  readonly kind: QuotaErrorKind

  constructor(kind: QuotaErrorKind, message: string) {
    super(message)
    this.kind = kind
  }
}

export function httpErrorKind(status: number): QuotaErrorKind {
  return status === 429 ? 'rate-limited' : 'unavailable'
}

export function classifyQuotaError(error: unknown): QuotaErrorKind {
  if (error instanceof Error && error.name === 'AbortError') return 'timeout'
  return error instanceof QuotaDisplayError ? error.kind : 'unavailable'
}

export function failedProvider(
  id: QuotaProvider['id'],
  name: string,
  error: unknown,
  fallback: string,
): QuotaProvider {
  return { id, name, windows: [], error: safeError(error, fallback), errorKind: classifyQuotaError(error) }
}

function safeError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.name === 'AbortError') return translateBackendError('Request timed out. Try again.')
  if (error instanceof QuotaDisplayError && error.message) return translateBackendError(error.message)
  return translateBackendError(fallback)
}
