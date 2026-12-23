import { parsePluginUrl } from './plugin-url.ts'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { isPluginId, isUuidV4 } from '#shared/types/id-patterns.ts'
import { PLUGIN_CONNECTION_ALLOWLIST } from './plugin-session-egress.ts'
import { contentTypeFor, readRegularFileWithin } from './regular-file.ts'
import { hasControlCharacter } from '#shared/utils/plain-text.ts'

export const PLUGIN_CONTENT_SECURITY_POLICY = "default-src 'none'; script-src agent-pets://plugin; worker-src data:; connect-src 'none'; img-src agent-pets://plugin; style-src agent-pets://plugin; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
export const PLUGIN_WORKER_CONTENT_SECURITY_POLICY = "default-src 'none'; script-src agent-pets://plugin; worker-src 'none'; connect-src 'none'; img-src agent-pets://plugin; style-src agent-pets://plugin; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
export const PLUGIN_PANEL_CONTENT_SECURITY_POLICY = "default-src 'none'; script-src agent-pets://plugin; connect-src 'none'; img-src agent-pets://plugin; style-src agent-pets://plugin; font-src agent-pets://plugin; media-src 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
export const PLUGIN_PROTOCOL_MAX_FILE_BYTES = 5 * 1024 * 1024

export interface PluginProtocolAssets {
  'index.html': string
  'host.js': string
}

export interface PluginProtocolOptions {
  pluginRootForId: (pluginId: string) => string | null
  hostAssets: PluginProtocolAssets
  pluginSkinAssetForId?: (pluginId: string, relativePath: string) => { data: Uint8Array; contentType: string } | null | undefined
    | Promise<{ data: Uint8Array; contentType: string } | null | undefined>
}

export interface PluginHostProtocolOptions {
  pluginRootForToken: (token: string) => string | null
  hostAssets: PluginProtocolAssets
}

export interface PluginPanelProtocolOptions {
  pluginRootForToken: (token: string) => string | null
  tokensCss: string
}

export interface PluginProtocolRequestLike {
  url: string
  method?: string
}

// 比共用讀檔多兩道限制：只接受乾淨的相對路徑段，且插件根目錄本身不可是符號連結。
async function readPluginFile(root: string, relativePath: string): Promise<Buffer | null> {
  if (!path.isAbsolute(root) || typeof relativePath !== 'string' || relativePath.length === 0
    || relativePath.length > 512 || relativePath.includes('\\')) return null
  if (relativePath.split('/').some(segment => !segment || segment === '.' || segment === '..')) return null
  try {
    const rootStat = await fs.lstat(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null
  } catch {
    return null
  }
  return readRegularFileWithin(root, relativePath, PLUGIN_PROTOCOL_MAX_FILE_BYTES)
}

const PLUGIN_FILE_EXTENSIONS = new Set(['.html', '.js', '.css', '.json', '.png', '.webp'])

// 插件只認得這幾種型別；其餘（含共用表裡的 jpg、woff2）一律當二進位。
function contentType(relativePath: string): string {
  return PLUGIN_FILE_EXTENSIONS.has(path.posix.extname(relativePath).toLowerCase())
    ? contentTypeFor(relativePath)
    : 'application/octet-stream'
}

function pluginResponse(relativePath: string, bytes: Uint8Array, policy: string, extra: Record<string, string> = {}, type = contentType(relativePath)): Response {
  return new Response(Uint8Array.from(bytes), {
    status: 200,
    headers: {
      'content-type': type,
      'x-content-type-options': 'nosniff',
      'content-security-policy': policy,
      [PLUGIN_CONNECTION_ALLOWLIST.header]: PLUGIN_CONNECTION_ALLOWLIST.value,
      ...extra,
    },
  })
}

const NO_STORE = { 'cache-control': 'no-store' }

function notFound(): Response {
  return new Response('Not found', { status: 404 })
}

export function createPluginPanelProtocolHandler(options: PluginPanelProtocolOptions): (request: PluginProtocolRequestLike) => Promise<Response> {
  return async request => {
    if (request.method && request.method !== 'GET') return new Response('Method not allowed', { status: 405 })
    try {
      const segments = parsePluginUrl(request.url)?.segments
      if (!segments || segments.length < 2) return notFound()
      const [scope, ...relativeSegments] = segments
      const relativePath = relativeSegments.join('/')
      if (scope === '_shared') {
        if (relativePath !== 'tokens.css' || typeof options.tokensCss !== 'string'
          || Buffer.byteLength(options.tokensCss, 'utf8') > 256 * 1024) return new Response('Not found', { status: 404 })
        return pluginResponse('tokens.css', new TextEncoder().encode(options.tokensCss), PLUGIN_PANEL_CONTENT_SECURITY_POLICY, NO_STORE)
      }
      if (!isUuidV4(scope ?? '')
        || !PLUGIN_FILE_EXTENSIONS.has(path.posix.extname(relativePath).toLowerCase())) {
        return new Response('Not found', { status: 404 })
      }
      const root = options.pluginRootForToken(scope)
      if (!root) return new Response('Not found', { status: 404 })
      const data = await readPluginFile(root, relativePath)
      if (!data) return new Response('Not found', { status: 404 })
      return pluginResponse(relativePath, data, PLUGIN_PANEL_CONTENT_SECURITY_POLICY, NO_STORE)
    } catch {
      return new Response('Not found', { status: 404 })
    }
  }
}

async function handlePluginHostProtocolRequest(requestUrl: string, options: PluginHostProtocolOptions): Promise<Response> {
  try {
    const url = parsePluginUrl(requestUrl)
    // 宿主只載入自己組出的網址，任何百分比編碼都不接受。
    if (!url || url.pathname.includes('%') || url.segments.length < 2) return notFound()
    const [tokenOrHost = '', ...relativeSegments] = url.segments
    const relativePath = relativeSegments.join('/')
    if (tokenOrHost === '_host') {
      if (!Object.hasOwn(options.hostAssets, relativePath)) return notFound()
      const bytes = new TextEncoder().encode(options.hostAssets[relativePath as keyof PluginProtocolAssets])
      return pluginResponse(relativePath, bytes, PLUGIN_CONTENT_SECURITY_POLICY)
    }
    if (!isUuidV4(tokenOrHost)) return notFound()
    const root = options.pluginRootForToken(tokenOrHost)
    if (!root) return notFound()
    const data = await readPluginFile(root, relativePath)
    return data ? pluginWorkerResponse(relativePath, data) : notFound()
  } catch {
    return notFound()
  }
}

function pluginWorkerResponse(relativePath: string, bytes: Uint8Array): Response {
  return pluginResponse(relativePath, bytes, PLUGIN_WORKER_CONTENT_SECURITY_POLICY, { 'access-control-allow-origin': '*' })
}

export function createPluginHostProtocolHandler(options: PluginHostProtocolOptions): (request: PluginProtocolRequestLike) => Promise<Response> {
  return async request => {
    if (request.method && request.method !== 'GET') return new Response('Method not allowed', { status: 405 })
    return await handlePluginHostProtocolRequest(request.url, options)
  }
}

export async function handlePluginProtocolRequest(requestUrl: string, options: PluginProtocolOptions): Promise<Response> {
  try {
    const segments = parsePluginUrl(requestUrl)?.segments
    if (!segments || segments.length < 2 || segments.some(hasControlCharacter)) return notFound()
    const [id = '', ...relativeSegments] = segments
    const relativePath = relativeSegments.join('/')
    if (id === '_host') {
      if (!Object.hasOwn(options.hostAssets, relativePath)) return notFound()
      const source = options.hostAssets[relativePath as keyof PluginProtocolAssets]
      return pluginResponse(relativePath, new TextEncoder().encode(source), PLUGIN_CONTENT_SECURITY_POLICY)
    }
    if (!isPluginId(id)) return notFound()
    const root = options.pluginRootForId(id)
    if (!root) return notFound()
    const skinAsset = await options.pluginSkinAssetForId?.(id, relativePath)
    if (skinAsset === null) return notFound()
    if (skinAsset) return pluginResponse(relativePath, skinAsset.data, PLUGIN_CONTENT_SECURITY_POLICY, NO_STORE, skinAsset.contentType)
    const data = await readPluginFile(root, relativePath)
    return data ? pluginResponse(relativePath, data, PLUGIN_CONTENT_SECURITY_POLICY) : notFound()
  } catch {
    return notFound()
  }
}
