import { DARWIN_PLATFORM } from './darwin.ts'
import { LINUX_PLATFORM } from './linux.ts'
import type { PortPlatform, SupportedPlatform } from './types.ts'
import { WIN32_PLATFORM } from './win32.ts'

const PLATFORMS = {
  darwin: DARWIN_PLATFORM,
  linux: LINUX_PLATFORM,
  win32: WIN32_PLATFORM,
} satisfies Record<SupportedPlatform, PortPlatform>

export function portPlatform(platform: NodeJS.Platform): PortPlatform | null {
  return Object.hasOwn(PLATFORMS, platform) ? PLATFORMS[platform as SupportedPlatform] : null
}
