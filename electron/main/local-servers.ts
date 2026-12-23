import type { Server } from 'node:http'
import type { LocalServerHealth, LocalServerHealthSnapshot, LocalServerId } from '#shared/types/reliability.ts'
import { listenOnLocalPort } from '../local-server-listen.ts'
import type { LocalPorts } from './ports.ts'
import { createServerHealthTracker, type ServerHealthTracker } from './server-health.ts'

export interface LocalServersDeps {
  ports: LocalPorts
  verbose: boolean
  onHealthChanged(snapshot: LocalServerHealthSnapshot): void
  onPersistentFailure(health: LocalServerHealth): void
}

/** 三個 loopback 伺服器共用的埠、監聽重試與健康狀態。 */
export interface LocalServers {
  readonly ports: LocalPorts
  readonly verbose: boolean
  register(id: LocalServerId): ReturnType<ServerHealthTracker['register']> & { port: number }
  listen(id: LocalServerId, server: Server, label: string): void
  snapshot(): LocalServerHealthSnapshot
  retry: ServerHealthTracker['retry']
}

export function createLocalServers(deps: LocalServersDeps): LocalServers {
  const { ports } = deps
  const health = createServerHealthTracker({ onChange: deps.onHealthChanged, onPersistentFailure: deps.onPersistentFailure })
  const register: LocalServers['register'] = id => ({ port: ports[id], ...health.register(id, ports[id]) })

  return {
    ports,
    verbose: deps.verbose,
    register,
    listen(id, server, label) {
      const { port, onStatus, onPersistentFailure, attach } = register(id)
      attach(listenOnLocalPort(server, port, {
        label,
        onStatus,
        onPersistentFailure,
        onListening: () => { if (deps.verbose) console.log(`${label} listening on http://127.0.0.1:${port}`) },
      }))
    },
    snapshot: health.snapshot,
    retry: health.retry,
  }
}

/** 停止接受新連線；已建立的連線要另外切斷。 */
export function closeServer(server: Server | null): null {
  server?.closeAllConnections?.()
  server?.close()
  return null
}
