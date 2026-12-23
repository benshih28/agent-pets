import { join } from 'node:path'
import { rasterContentType } from '#shared/utils/pet-sprite-validation.ts'
import { sanitizePetId } from '../pet-id.ts'
import { MAX_PET_IMAGE_BYTES } from '../pet-file-limits.ts'
import { contentTypeFor, readRegularFileWithin } from '../regular-file.ts'

const APP_FILE_MAX_BYTES = 25 * 1024 * 1024
const SPRITESHEET = 'spritesheet.webp'

export interface AppProtocolDeps {
  rendererRoot: string
  customPetsRoot(): string
  /** 匯入中的寵物用一次性 token 定址，查不到就是 null。 */
  importPreviewDirectory(token: string): string | null
  pluginRequest(url: string): Promise<Response>
  themeRequest(url: string, method: string): Promise<Response>
}

const notFound = () => new Response('Not found', { status: 404 })

// Not Uint8Array.from(): it copies up to 20 MB per sprite or preview request.
function respond(data: Buffer, contentType: string, headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength), {
    status: 200,
    headers: { 'content-type': contentType, 'x-content-type-options': 'nosniff', ...headers },
  })
}

async function spritesheetResponse(root: string, relativePath: string, headers?: Record<string, string>): Promise<Response> {
  const data = await readRegularFileWithin(root, relativePath, MAX_PET_IMAGE_BYTES)
  const contentType = data ? rasterContentType(data) : null
  return data && contentType ? respond(data, contentType, headers) : notFound()
}

/** `agent-pets://` 的唯一入口：每個 hostname 是一條路由，其他一律 404。 */
export function createAppProtocolHandler(deps: AppProtocolDeps): (request: { method: string; url: string }) => Promise<Response> {
  const routes = new Map<string, (pathname: string, request: { method: string; url: string }) => Promise<Response>>([
    ['plugin', (_pathname, request) => deps.pluginRequest(request.url)],
    ['panel-theme', (_pathname, request) => deps.themeRequest(request.url, request.method)],
    ['app', async pathname => {
      const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
      const data = await readRegularFileWithin(deps.rendererRoot, relativePath, APP_FILE_MAX_BYTES)
      return data ? respond(data, contentTypeFor(relativePath)) : notFound()
    }],
    ['import-preview', async pathname => {
      const token = pathname.match(/^\/([0-9a-f]{32})\/spritesheet$/)?.[1]
      const directory = token ? deps.importPreviewDirectory(token) : null
      return directory ? spritesheetResponse(directory, SPRITESHEET, { 'cache-control': 'no-store' }) : notFound()
    }],
    ['custom', async pathname => {
      const safeId = sanitizePetId(pathname.match(/^\/([a-zA-Z0-9_.-]{1,64})\/spritesheet\.webp$/)?.[1])
      return safeId ? spritesheetResponse(deps.customPetsRoot(), join(safeId, SPRITESHEET)) : notFound()
    }],
  ])

  return async request => {
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 })
    try {
      const url = new URL(request.url)
      const pathname = decodeURIComponent(url.pathname)
      return await routes.get(url.hostname)?.(pathname, request) ?? notFound()
    } catch {
      return notFound()
    }
  }
}
