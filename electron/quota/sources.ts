import type { QuotaFamilyKey } from '#shared/types/agent.ts'
import { CLAUDE_QUOTA_SOURCE } from './claude.ts'
import { CODEX_QUOTA_SOURCE } from './codex.ts'
import type { QuotaProviderSource } from './service.ts'

// 鍵的順序就是面板上 provider 的順序。
export const QUOTA_SOURCES = Object.freeze({
  codex: CODEX_QUOTA_SOURCE,
  claude: CLAUDE_QUOTA_SOURCE,
} satisfies Record<QuotaFamilyKey, QuotaProviderSource>)
