import path from 'node:path'
import { hasControlCharacter } from '#shared/utils/plain-text.ts'

const MAX_PATH_LENGTH = 4096
// Document packages such as .xcodeproj are covered by the reveal-only behaviour, not by this list.
const MAC_PACKAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.app', '.appex', '.action', '.bundle', '.component', '.driver', '.framework', '.kext', '.mdimporter', '.mpkg',
  '.pkg', '.plugin', '.prefpane', '.qlgenerator', '.saver', '.systemextension', '.wdgt', '.workflow', '.xpc',
])

export interface DirectoryStat {
  isDirectory(): boolean
}

/** 檢查資料夾需要的檔案系統操作；由呼叫端注入。 */
export interface DirectoryProbe {
  platform: NodeJS.Platform
  realpath(target: string): Promise<string>
  stat(target: string): Promise<DirectoryStat>
  exists(target: string): Promise<boolean>
}

function pathApi(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

export function isUsableProjectPath(value: unknown, platform: NodeJS.Platform): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_LENGTH) return false
  if (hasControlCharacter(value)) return false
  if (!pathApi(platform).isAbsolute(value)) return false
  // UNC and device paths would make Explorer contact a remote host (and send credentials).
  if (platform === 'win32' && /^[\\/]{2}/.test(value)) return false
  // 只收「磁碟機代號 + 絕對路徑」：排除 `\??\` 前綴與 NTFS 替代資料流 `a:stream`。
  if (platform === 'win32' && (!/^[A-Za-z]:[\\/]/.test(value) || value.indexOf(':', 2) !== -1)) return false
  return true
}

// Backslash is an escape in POSIX shells but the separator on Windows, where cmd's % and ^ are refused instead.
const POSIX_SHELL_METACHARACTERS = /[;|&$`<>(){}*?!"'\\]|\s#/
// PowerShell 也把彎引號（U+2018-201F）當成引號；`[` `]` 在 PowerShell 是萬用字元；空白後的 `#` 會開始註解。
const WINDOWS_SHELL_METACHARACTERS = /[;|&$`<>(){}*?!"'%^\u2018-\u201f[\]]|\s#/

export function isShellSafePath(value: string, platform: NodeJS.Platform): boolean {
  if (hasControlCharacter(value)) return false
  return !(platform === 'win32' ? WINDOWS_SHELL_METACHARACTERS : POSIX_SHELL_METACHARACTERS).test(value)
}

export async function verifyProjectDirectory(
  value: unknown,
  deps: DirectoryProbe,
): Promise<string | null> {
  if (!isUsableProjectPath(value, deps.platform)) return null
  let real: string
  try {
    real = await deps.realpath(value)
  } catch {
    return null
  }
  // realpath resolved every link; check the result again (a link may point at a UNC share).
  if (!isUsableProjectPath(real, deps.platform)) return null
  try {
    if (!(await deps.stat(real)).isDirectory()) return null
  } catch {
    return null
  }
  const api = pathApi(deps.platform)
  if (deps.platform === 'darwin') {
    if (MAC_PACKAGE_EXTENSIONS.has(api.extname(real).toLowerCase())) return null
    if (await deps.exists(api.join(real, 'Contents', 'Info.plist'))) return null
  }
  // Shell namespace junctions ("name.{CLSID}") open a shell extension, not a folder; refused at any level, not just the last.
  if (deps.platform === 'win32' && /\.\{[0-9a-f-]+\}(?:[\\/]|$)/i.test(real)) return null
  return real
}
