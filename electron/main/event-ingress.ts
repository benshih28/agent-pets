import type { Server } from 'node:http'
import { request as httpRequest } from 'node:http'
import type { BrowserWindow } from 'electron'
import { INTEGRATION_TEST_EVENT, isIntegrationTestEvent, type AgentStatusEvent } from '#shared/types/agent.ts'
import { LOCAL_WIRE_HEADERS, LOCAL_WIRE_HOST, LOCAL_WIRE_PATHS } from '#shared/types/local-wire.ts'
import { createEventServer, type EventIngressNormalizer } from '../event-server.ts'
import type { IntegrationTestSource } from '../ipc/integrations.ts'
import type { HookStartupMarker } from './hook-startup-marker.ts'
import { closeServer, type LocalServers } from './local-servers.ts'
import { SessionSnapshotStore, type SessionSnapshotEntry } from './session-snapshot.ts'
import { createTurnEndWatcher, type TurnEndWatcher, type TurnEndWatcherDeps } from './turn-end-watcher.ts'
import { liveWindow, type WindowPair } from './window-pair.ts'

const TEST_TIMEOUT_MS = 1_500

export interface EventIngressDeps {
  windows: WindowPair
  servers: Pick<LocalServers, 'ports' | 'register' | 'verbose'>
  hookMarker: Pick<HookStartupMarker, 'listening' | 'clear'>
  transcripts: Pick<TurnEndWatcherDeps, 'configDir' | 'hasTranscript' | 'locate' | 'probe' | 'endedSessions' | 'onTurnEnd'>
  normalize: EventIngressNormalizer
  /** 每個事件依序送給各服務；一個失敗不影響其他。 */
  consumers: ReadonlyArray<{ name: string; handle(event: AgentStatusEvent): void }>
}

/** agent hook 事件的入口：本機伺服器、工作階段快照、漏掉的結束事件補送，以及整合測試。 */
export interface EventIngress {
  start(token: string): void
  sessions(): SessionSnapshotEntry[]
  sendTestEvent(source: IntegrationTestSource, sessionId: string, state: 'thinking' | 'offline'): Promise<void>
  /** 確認測試事件真的由這個程式收到，而不是另一個佔著埠的執行個體。 */
  waitForTestReceipt(sessionId: string): Promise<void>
  close(): void
}

function postEvent(port: number, token: string, event: object): Promise<void> {
  const body = JSON.stringify(event)
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: LOCAL_WIRE_HOST,
      port,
      path: LOCAL_WIRE_PATHS.events,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        [LOCAL_WIRE_HEADERS.eventToken]: token,
      },
    }, response => {
      response.resume()
      response.on('end', () => {
        if (response.statusCode === 204) resolve()
        else reject(new Error(`Event server returned ${response.statusCode ?? 'no status'}`))
      })
    })
    request.setTimeout(TEST_TIMEOUT_MS, () => request.destroy(new Error('Event server timed out')))
    request.on('error', reject)
    request.end(body)
  })
}

export function createEventIngress(deps: EventIngressDeps): EventIngress {
  const snapshot = new SessionSnapshotStore()
  const pendingTests = new Map<string, () => void>()
  let token = ''
  let server: Server | null = null
  let watcher: TurnEndWatcher | null = null

  function onEvent(event: AgentStatusEvent): void {
    if (isIntegrationTestEvent(event)) pendingTests.get(event.sessionId)?.()
    snapshot.record(event)
    for (const { name, handle } of deps.consumers) {
      try {
        handle(event)
      } catch (error) {
        console.error(`${name} event handling failed`, error)
      }
    }
  }

  // agent 沒送結束事件時（中斷、拒絕工具、程序被結束），由它留在本機的紀錄補上；走同一條事件流程。
  function startWatcher(dispatch: TurnEndWatcherDeps['dispatch']): void {
    watcher = createTurnEndWatcher({
      ...deps.transcripts,
      now: Date.now,
      sessions: () => snapshot.list(),
      session: (source, sessionId) => snapshot.get(source, sessionId),
      dispatch,
    })
    watcher.start()
  }

  function start(eventToken: string): void {
    if (server) return
    token = eventToken
    try {
      server = openServer(eventToken)
    } catch (error) {
      deps.hookMarker.clear()
      throw error
    }
  }

  function openServer(eventToken: string): Server {
    const { port, onStatus, onPersistentFailure, attach } = deps.servers.register('event')
    return createEventServer(
      () => deps.windows.all().map(liveWindow).filter((window): window is BrowserWindow => window !== null),
      eventToken,
      onEvent,
      deps.normalize,
      {
        port,
        verbose: deps.servers.verbose,
        onStatus: status => {
          if (status.state === 'listening') deps.hookMarker.listening()
          onStatus(status)
        },
        onPersistentFailure: status => {
          // 埠一直綁不上時，hook 不該再為了等它而重試。
          deps.hookMarker.clear()
          onPersistentFailure(status)
        },
        onHandle: attach,
        onDispatcher: startWatcher,
      },
    )
  }

  function waitForTestReceipt(sessionId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const finish = (settle: () => void) => {
        clearTimeout(timeout)
        pendingTests.delete(sessionId)
        settle()
      }
      const timeout = setTimeout(
        () => finish(() => reject(new Error('Live event was not received by this Agent Pets instance'))),
        TEST_TIMEOUT_MS,
      )
      pendingTests.set(sessionId, () => finish(resolve))
    })
  }

  return {
    start,
    sessions: () => snapshot.list(),
    sendTestEvent: (source, sessionId, state) => postEvent(deps.servers.ports.event, token, {
      source,
      sessionId,
      project: 'Agent Pets Test',
      state,
      originalEvent: INTEGRATION_TEST_EVENT,
      timestamp: Date.now(),
    }),
    waitForTestReceipt,
    close: () => {
      // 先停掉會往事件流程送事件的監看，再關事件伺服器。
      watcher?.stop()
      watcher = null
      server = closeServer(server)
    },
  }
}
