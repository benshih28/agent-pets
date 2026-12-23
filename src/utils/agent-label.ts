// 測試直接用 Node 載入這個檔，執行期 import 必須用相對路徑。
import { t } from '#src/i18n.ts'
import { AGENT_ADAPTER_REGISTRY } from '#shared/types/agent-adapter.ts'
import type { TranslationKey } from '#shared/i18n.ts'
import type { AgentFamilyKey } from '#shared/types/agent.ts'

// key 是既有的 i18n key（ProjectMcpPanel 也用），不能改名。
const FAMILY_LABEL_KEYS = {
  codex: 'clientCodex',
  claude: 'clientClaudeCode',
  opencode: 'clientOpenCode',
} as const satisfies Record<AgentFamilyKey, TranslationKey>

const LABEL_KEY_BY_ADAPTER: ReadonlyMap<string, TranslationKey> = new Map(
  AGENT_ADAPTER_REGISTRY.flatMap(adapter => adapter.family ? [[adapter.id, FAMILY_LABEL_KEYS[adapter.family]] as const] : []),
)

export function agentDisplayName(adapterId: string): string {
  const key = LABEL_KEY_BY_ADAPTER.get(adapterId)
  return key ? t(key) : adapterId
}
