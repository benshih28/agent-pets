import { errorMessage } from '../error-message.ts'
import type { IntegrationTarget } from '../integrations/installer.ts'
import { isAgentSource, type AgentSource } from '#shared/types/agent.ts'
import type { IpcGroupHandlers } from './register.ts'

export type IntegrationTestSource = AgentSource

// 'claude' 是舊版面板送的安裝目標（跟 claudeCode 同義），installer 仍接受，這裡不能拿掉。
const INTEGRATION_TARGETS: ReadonlySet<string> = new Set<IntegrationTarget>(['opencode', 'codex', 'claude', 'claudeCode'])

export function isIntegrationTarget(value: unknown): value is IntegrationTarget {
  return typeof value === 'string' && INTEGRATION_TARGETS.has(value)
}

export interface IntegrationIpcDependencies {
  sendIntegrationTestEvent(source: IntegrationTestSource, sessionId: string, state: 'thinking' | 'offline'): Promise<void>
  waitForIntegrationTestReceipt(sessionId: string): Promise<void>
  installIntegration(target?: IntegrationTarget): unknown
  uninstallIntegration(target?: IntegrationTarget | 'all'): unknown
  /** 等 agent 設定目錄解析完成（login shell 查詢）才改寫設定檔，避免先寫到預設位置。 */
  agentConfigReady(): Promise<void>
}

export function createIntegrationIpc(deps: IntegrationIpcDependencies): IpcGroupHandlers<'integrations'> {
  return {
    testIntegration: async (_context, source) => {
      if (!isAgentSource(source)) {
        return { ok: false, error: 'Unsupported integration source' }
      }

      const sessionId = `agent-pets-test-${source}-${Date.now()}`
      try {
        const receipt = deps.waitForIntegrationTestReceipt(sessionId)
        await Promise.all([
          deps.sendIntegrationTestEvent(source, sessionId, 'thinking'),
          receipt,
        ])
        setTimeout(() => {
          void deps.sendIntegrationTestEvent(source, sessionId, 'offline').catch(() => {})
        }, 2_500)
        return { ok: true, verifiedAt: Date.now() }
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    },

    installIntegrations: async (_context, target) => {
      if (target !== undefined && !isIntegrationTarget(target)) {
        return { ok: false, error: 'Unsupported integration target' }
      }
      try {
        await deps.agentConfigReady()
        await deps.installIntegration(target)
        return { ok: true }
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    },

    uninstallIntegrations: async (_context, target) => {
      // 'all' also removes tokens and bridge scripts (full cleanup before removing the app).
      if (target !== undefined && target !== 'all' && !isIntegrationTarget(target)) {
        return { ok: false, error: 'Unsupported integration target' }
      }
      try {
        await deps.agentConfigReady()
        await deps.uninstallIntegration(target as IntegrationTarget | 'all' | undefined)
        return { ok: true }
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    },
  }
}
