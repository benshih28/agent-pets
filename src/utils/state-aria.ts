import { t } from '#src/i18n.ts'
import { statePresentation } from '#src/utils/agent-state-presentation.ts'

export function stateAriaLabel(state: string): string {
  return t(statePresentation(state).ariaKey)
}
