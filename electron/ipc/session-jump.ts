import { isAgentSource } from '#shared/types/agent.ts'
import { isSessionJumpAction, type SessionJumpAction, type SessionJumpResult } from '#shared/types/session-jump.ts'
import { agentSessionKey } from '#shared/utils/session-key.ts'
import type { IpcGroupHandlers } from './register.ts'
import { MAX_SESSION_ID_LENGTH } from '../event-normalizer.ts'
import { asRecord } from '#shared/utils/value-guards.ts'

export interface SessionJumpIpcDependencies {
  runSessionJump(action: SessionJumpAction, key: string): Promise<SessionJumpResult>
}

function isValidSessionJumpRequest(value: unknown): value is { action: SessionJumpAction; source: string; sessionId: string } {
  const raw = asRecord(value)
  if (!raw) return false
  if (Object.keys(raw).length !== 3) return false
  return isSessionJumpAction(raw.action)
    && isAgentSource(raw.source)
    && typeof raw.sessionId === 'string' && raw.sessionId.length > 0 && raw.sessionId.length <= MAX_SESSION_ID_LENGTH
}

export function createSessionJumpIpc(deps: SessionJumpIpcDependencies): IpcGroupHandlers<'sessionJump'> {
  return {
    runSessionJump: async (_context, payload) => {
      if (!isValidSessionJumpRequest(payload)) return { ok: false, error: 'invalid_request' }
      return deps.runSessionJump(payload.action, agentSessionKey(payload))
    },
  }
}
