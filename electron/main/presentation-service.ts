import type { Server } from 'node:http'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import type { PresentationIntent, PresentationStatusSnapshot } from '#shared/types/presentation.ts'
import { normalizePresentationStatus, PresentationController } from '../presentation-controller.ts'
import { createPresentationMcpServer } from '../presentation-mcp.ts'
import { closeServer, type LocalServers } from './local-servers.ts'

export interface PresentationServiceDeps {
  servers: Pick<LocalServers, 'listen'>
  preferences(): DesktopPreferences
  broadcast(intent: PresentationIntent): void
}

export interface PresentationService {
  start(token: string): void
  submitPluginReaction(pluginId: string, input: unknown): ReturnType<PresentationController['submitPluginReaction']> | null
  setStatus(status: PresentationStatusSnapshot): void
  clear(): void
  close(): void
}

/** 讓 agent 與插件請寵物做動作的入口。 */
export function createPresentationService(deps: PresentationServiceDeps): PresentationService {
  let controller: PresentationController | null = null
  let server: Server | null = null
  let status: PresentationStatusSnapshot = { activePets: [], dnd: false, enabled: true }

  return {
    start: token => {
      if (controller) return
      controller = new PresentationController({
        emit: deps.broadcast,
        getStatus: () => {
          const { dndEnabled, presentationMcpEnabled } = deps.preferences()
          return normalizePresentationStatus({ ...status, dnd: dndEnabled, enabled: presentationMcpEnabled })
        },
      })
      server = createPresentationMcpServer({ token, controller })
      deps.servers.listen('presentation', server, 'Presentation MCP')
    },
    submitPluginReaction: (pluginId, input) => controller?.submitPluginReaction(pluginId, input) ?? null,
    setStatus: next => { status = next },
    clear: () => controller?.clear(),
    close: () => {
      server = closeServer(server)
      controller = null
    },
  }
}
