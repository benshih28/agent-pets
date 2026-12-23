import type { AgentStatusEvent } from '#shared/types/agent.ts'
import { windowsExecutablesFor } from '#shared/types/host-app.ts'
import { asRecord } from '#shared/utils/value-guards.ts'
import { parseHostHints, resolveHostBundleId } from './host-app.ts'

export interface SessionJumpContext {
  /** Raw `project` (cwd) string from the event; validated before any use. */
  projectPath?: string
  bundleId?: string
}

// A WeakMap keyed by the event object never reaches a renderer (IPC clones the event's own fields only).
const contexts = new WeakMap<AgentStatusEvent, SessionJumpContext>()

function rawField(input: unknown, key: string): unknown {
  return asRecord(input)?.[key]
}

export function withSessionJumpContext(
  input: unknown,
  event: AgentStatusEvent,
  platform: NodeJS.Platform = process.platform,
): AgentStatusEvent {
  const bundleId = event.host ? parseHostHints(rawField(input, 'host'))?.bundleId : undefined
  const projectPath = rawField(input, 'project')
  const next = event.host
    ? {
        ...event,
        host: {
          kind: event.host.kind,
          app: event.host.app,
          switchable: event.adapterId !== undefined
            && event.adapterId !== 'generic-http'
            && (platform === 'darwin'
              ? resolveHostBundleId(event.host.app, bundleId) !== null
              : platform === 'win32' && windowsExecutablesFor(event.host.app).length > 0),
        },
      }
    : event
  contexts.set(next, {
    ...(typeof projectPath === 'string' ? { projectPath } : {}),
    ...(bundleId ? { bundleId } : {}),
  })
  return next
}

export function takeSessionJumpContext(event: AgentStatusEvent): SessionJumpContext | undefined {
  const context = contexts.get(event)
  contexts.delete(event)
  return context
}
