import type { AGENT_FAMILY_REGISTRY, AgentFamilyKey } from '#shared/types/agent.ts'
import { CLAUDE_USAGE_FORMAT } from './claude-format.ts'
import { CODEX_USAGE_FORMAT } from './codex-format.ts'
import type { UsageLogFormat } from './format.ts'

type LocalUsageFamilyKey = {
  [K in AgentFamilyKey]: (typeof AGENT_FAMILY_REGISTRY)[K]['localUsageSource'] extends null ? never : K
}[AgentFamilyKey]

// 鍵的順序就是掃描順序，決定檔案名額先給誰。
export const LOCAL_USAGE_FORMATS = Object.freeze({
  codex: CODEX_USAGE_FORMAT,
  claude: CLAUDE_USAGE_FORMAT,
} satisfies Record<LocalUsageFamilyKey, UsageLogFormat>)
