export interface PluginUrl {
  /** 尚未解碼的路徑。 */
  pathname: string
  segments: string[]
}

/** `agent-pets://plugin/…`；origin 不符，或任一段解碼後可能改變路徑語意時回 null。 */
export function parsePluginUrl(value: string): PluginUrl | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'agent-pets:' || url.hostname !== 'plugin' || url.username || url.password || url.port
      || url.search || url.hash || !url.pathname.startsWith('/')) return null
    const segments = url.pathname.slice(1).split('/').map(segment => decodeURIComponent(segment))
    if (segments.some(segment => !segment || segment === '.' || segment === '..'
      || segment.includes('/') || segment.includes('\\') || segment.includes('%'))) return null
    return { pathname: url.pathname, segments }
  } catch {
    return null
  }
}
