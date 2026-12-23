import { isOpaqueId128 as isIdentifier } from '#shared/types/id-patterns.ts'
import { isRecord } from '#shared/utils/value-guards.ts'
import type { AdapterPermissionDecision, PermissionAdapterPort, PermissionDeliveryResult } from '../permission-broker.ts'
import type { PermissionAdapterSource } from './wire.ts'

/** 決定 → 等 agent 來取 → 回報結果。broker 端的一次 respond 對應 HTTP 端的一次 poll 與 complete。 */
export interface RelayHandle {
  relayKey: string
}

interface PendingDelivery {
  decision: Readonly<AdapterPermissionDecision>
  resolve: (result: PermissionDeliveryResult) => void
  reject: (error: Error) => void
  detachAbort: () => void
}

export class PermissionAdapterRelay {
  private readonly pending = new Map<string, PendingDelivery>()

  createPort(id: PermissionAdapterSource): PermissionAdapterPort {
    return {
      id,
      capabilities: {
        permissions: 'respond',
        permissionModes: ['allow_once', 'deny'],
      },
      respond: (handle, decision, signal) => this.respond(handle, decision, signal),
    }
  }

  poll(relayKey: string): Pick<AdapterPermissionDecision, 'decisionId' | 'decision'> | null {
    const delivery = this.pending.get(relayKey)
    if (!delivery) return null
    return {
      decisionId: delivery.decision.decisionId,
      decision: delivery.decision.decision,
    }
  }

  complete(
    relayKey: string,
    decisionId: string,
    result: PermissionDeliveryResult,
  ): boolean {
    const delivery = this.pending.get(relayKey)
    if (!delivery || delivery.decision.decisionId !== decisionId) return false
    this.pending.delete(relayKey)
    delivery.detachAbort()
    delivery.resolve(result)
    return true
  }

  shutdown(): void {
    for (const delivery of this.pending.values()) {
      delivery.detachAbort()
      delivery.reject(new Error('Permission adapter relay stopped'))
    }
    this.pending.clear()
  }

  private respond(
    handle: unknown,
    decision: Readonly<AdapterPermissionDecision>,
    signal: AbortSignal,
  ): Promise<PermissionDeliveryResult> {
    if (!isRelayHandle(handle) || this.pending.has(handle.relayKey) || signal.aborted) {
      return Promise.resolve('rejected')
    }

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const delivery = this.pending.get(handle.relayKey)
        if (!delivery || delivery.decision.decisionId !== decision.decisionId) return
        this.pending.delete(handle.relayKey)
        delivery.detachAbort()
        reject(new Error('Permission delivery aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.pending.set(handle.relayKey, {
        decision,
        resolve,
        reject,
        detachAbort: () => signal.removeEventListener('abort', onAbort),
      })
    })
  }
}

function isRelayHandle(value: unknown): value is RelayHandle {
  return isRecord(value) && isIdentifier(value.relayKey)
}
