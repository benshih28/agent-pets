import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { LOCAL_WIRE_HEADERS, LOCAL_WIRE_PATHS } from '#shared/types/local-wire.ts'
import { createFixedWindow, type FixedWindow } from './fixed-window.ts'
import { hasJsonContentType, JSON_RESPONSE_HEADERS, readBoundedJson, sendJson, tokenMatches } from './loopback-http.ts'
import type { PermissionBroker } from './permission-broker.ts'
import { createExternalPermissionRequests, type PermissionReply } from './permission/external-requests.ts'
import type { PermissionAdapterRelay } from './permission/relay.ts'
import { readCreatePayload, readRequestLookup, readResultPayload, readSessionLookup, type PermissionAdapterSource } from './permission/wire.ts'

const MAX_BODY_BYTES = 16 * 1024
// Per plugin instance, so one noisy instance cannot use up another's budget;
// the per-host cap is a looser backstop for unparsed bodies.
const MAX_CREATE_REQUESTS_PER_MINUTE = 60
const MAX_CREATE_REQUESTS_PER_MINUTE_PER_HOST = 240
const MAX_BUDGET_WINDOWS = 256

export interface PermissionAdapterServerOptions {
  token: string
  broker: PermissionBroker
  relay: PermissionAdapterRelay
  now?: () => number
  randomId?: () => string
  // A disabled source gets 503 so the agent falls back to its own prompt.
  isSourceEnabled?: (source: PermissionAdapterSource) => boolean
}

type Route = (request: IncomingMessage) => PermissionReply | Promise<PermissionReply>

const INVALID_REQUEST: PermissionReply = { status: 400, body: { error: 'invalid_request' } }
const RATE_LIMITED: PermissionReply = { status: 429, body: { error: 'rate_limited' } }

export function createPermissionAdapterServer(options: PermissionAdapterServerOptions): Server {
  const now = options.now ?? Date.now
  const createWindows = new Map<string, FixedWindow>()
  const expectedToken = Buffer.from(options.token)
  const requests = createExternalPermissionRequests(options)

  /** 讀 body → 驗證 → 處理；驗證不過一律 400。 */
  const jsonRoute = <Payload>(read: (data: unknown) => Payload | null, handle: (payload: Payload) => PermissionReply): Route => async request => {
    const payload = read(await readJsonBody(request))
    return payload ? handle(payload) : INVALID_REQUEST
  }

  const create = jsonRoute(readCreatePayload, payload => {
    if (!admitCreate(createWindows, `instance:${payload.source}:${payload.instanceId}`, now(), MAX_CREATE_REQUESTS_PER_MINUTE)) return RATE_LIMITED
    if (options.isSourceEnabled && !options.isSourceEnabled(payload.source)) return { status: 503, body: { error: 'source_disabled' } }
    return requests.create(payload)
  })

  const routes: ReadonlyMap<string, Route> = new Map<string, Route>([
    [LOCAL_WIRE_PATHS.permissionRequest, request => (
      admitCreate(createWindows, `host:${request.socket.remoteAddress ?? 'loopback'}`, now(), MAX_CREATE_REQUESTS_PER_MINUTE_PER_HOST)
        ? create(request)
        : RATE_LIMITED
    )],
    [LOCAL_WIRE_PATHS.permissionDecision, jsonRoute(readRequestLookup, requests.decision)],
    [LOCAL_WIRE_PATHS.permissionResult, jsonRoute(readResultPayload, requests.result)],
    [LOCAL_WIRE_PATHS.permissionResolved, jsonRoute(readRequestLookup, requests.resolved)],
    [LOCAL_WIRE_PATHS.permissionResolvedSession, jsonRoute(readSessionLookup, requests.resolvedSession)],
  ])

  function refuse(request: IncomingMessage): PermissionReply | null {
    if (request.headers.origin) return { status: 403, body: { error: 'browser_origins_forbidden' } }
    if (!isLoopback(request.socket.remoteAddress)) return { status: 403, body: { error: 'forbidden' } }
    if (!tokenMatches(request.headers[LOCAL_WIRE_HEADERS.permissionToken], expectedToken)) return { status: 401, body: { error: 'unauthorized' } }
    if (!hasJsonContentType(request)) return { status: 415, body: { error: 'application_json_required' } }
    return null
  }

  return createServer(async (request, response) => {
    setSecurityHeaders(response)
    const route = request.method === 'POST' ? routes.get(request.url?.split('?')[0] ?? '') : undefined
    const { status, body } = refuse(request) ?? await route?.(request) ?? { status: 404, body: { error: 'not_found' } }
    if (body) {
      sendJson(response, status, body)
      return
    }
    response.statusCode = status
    response.end()
  })
}

function isLoopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

// 過大、空 body、錯誤 JSON 與中斷一律回 null，由各路由轉成 400 `invalid_request`（沒有 413）。
async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const body = await readBoundedJson(request, MAX_BODY_BYTES)
  return body.ok ? body.value : null
}

// 先設好，讓沒有 body 的 204 回應也帶同一組 header。
function setSecurityHeaders(response: ServerResponse): void {
  for (const [name, value] of Object.entries(JSON_RESPONSE_HEADERS)) response.setHeader(name, value)
}

function admitCreate(windows: Map<string, FixedWindow>, key: string, now: number, limit: number): boolean {
  let window = windows.get(key)
  if (!window) {
    if (windows.size >= MAX_BUDGET_WINDOWS) {
      for (const [existingKey, existing] of windows) if (existing.expired(now)) windows.delete(existingKey)
    }
    window = createFixedWindow(limit, 60_000)
    windows.set(key, window)
  }
  return window.admit(now)
}
