import { ConfigRefusedError } from '../safe-config-write.ts'
import { tomlTableRange } from './toml-table.ts'

// 全是字串進字串出的 Codex 格式規則；讀寫檔在 codex.ts。

const HOOKS_ON = /^\s*hooks\s*=\s*true\s*(#.*)?$/

/**
 * TOML 不允許同名的表出現兩次。舊版看不懂 `[features] # 註解` 這類表頭，會在後面多寫一張只有 `hooks = true` 的表，
 * 使整份設定失效；移除那些多寫的表，回傳是否有移除。
 */
function dropDuplicateFeatureTables(lines: string[]): boolean {
  const first = tomlTableRange(lines, 'features')
  let dropped = false
  for (let from = first?.[1] ?? lines.length; from < lines.length;) {
    const next = tomlTableRange(lines.slice(from), 'features')
    if (!next) break
    const [header, end] = [next[0] + from, next[1] + from]
    const body = lines.slice(header + 1, end).filter(line => line.trim() !== '')
    if (body.length === 1 && HOOKS_ON.test(body[0]!)) {
      lines.splice(header, end - header)
      dropped = true
      from = header
    } else from = end
  }
  return dropped
}

export function enableCodexHooksFeatureText(existing: string): { content: string, added: boolean } {
  const eol = existing.includes('\r\n') ? '\r\n' : '\n'
  const lines = existing
    .split(/\r?\n/)
    .filter(line => !/^\s*codex_hooks\s*=/.test(line))
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  // 多寫的那張表沒了，這次補進原表的 hooks 就是我們加的，照常記為 added。
  dropDuplicateFeatureTables(lines)

  const features = tomlTableRange(lines, 'features')
  let added = false

  if (!features) {
    if (lines.length > 0) lines.push('')
    lines.push('[features]', 'hooks = true')
    added = true
  } else {
    const [header, end] = features
    const hooksIndex = lines.findLastIndex((line, index) => index > header && index < end && /^\s*hooks\s*=/.test(line))
    if (hooksIndex === -1) {
      lines.splice(end, 0, 'hooks = true')
      added = true
    } else {
      lines[hooksIndex] = 'hooks = true'
    }
  }

  return { content: lines.join(eol).replace(/(\r?\n)*$/, eol), added }
}

export function disableCodexHooksFeatureText(existing: string): string {
  const eol = existing.includes('\r\n') ? '\r\n' : '\n'
  const lines = existing.split(/\r?\n/)
  // 我們寫的是多出來的那張表，原表裡的 hooks 是使用者自己的。
  if (dropDuplicateFeatureTables(lines)) return tidy(lines, eol)
  const features = tomlTableRange(lines, 'features')
  if (!features) return existing
  const [featuresIndex, end] = features
  const body = lines.slice(featuresIndex + 1, end)
  const kept = body.filter(line => !HOOKS_ON.test(line))
  if (kept.length === body.length) return existing
  const meaningful = kept.some(line => line.trim() !== '')
  const next = meaningful
    ? [...lines.slice(0, featuresIndex + 1), ...kept, ...lines.slice(end)]
    : [...lines.slice(0, featuresIndex), ...lines.slice(end)]
  return tidy(next, eol)
}

function tidy(lines: readonly string[], eol: string): string {
  const joined = lines.join(eol).replace(/(\r?\n){3,}/g, `${eol}${eol}`)
  return joined.trim() === '' ? '' : joined.replace(/(\r?\n)*$/, eol)
}

export function isCodexHooksFeatureEnabled(config: string | null): boolean {
  if (!config) return false
  const lines = config.split(/\r?\n/)
  const features = tomlTableRange(lines, 'features')
  if (!features) return false
  const setting = lines.slice(features[0] + 1, features[1])
    .map(line => /^\s*hooks\s*=\s*(true|false)\s*(#.*)?$/.exec(line)?.[1])
    .find(Boolean)
  return setting === 'true'
}

// 不需任何引號、在 cmd.exe 與 PowerShell 都會被解析成同一個路徑的字元集。
const WINDOWS_BARE_PATH = /^[A-Za-z0-9_.:\\-]+$/
// Paths that cannot be quoted safely (newline/NUL everywhere; `"`, `%`, `$` and backtick on Windows) are refused with ConfigRefusedError.
// Windows 的 Codex 用 PowerShell 執行 hook：`"C:\...\agent-hook.cmd" codex` 是語法錯誤，hook 會被靜默略過，
// 所以一般路徑不加引號（也與舊版安裝相同，不會讓 Codex 的 hook 信任失效）；含空白或非 ASCII 的路徑才經由 `cmd /d /c "..."`。
export function codexHookCommand(options: { isWindows: boolean, nodeBin: string, hookScript: string, wrapper: string }): string {
  const refuse = (value: string, pattern: RegExp) => {
    if (pattern.test(value)) {
      throw new ConfigRefusedError('unsafe', value, 'A path contains characters that cannot be quoted safely in a hook command; Agent Pets did not modify the hook configuration.')
    }
  }
  if (options.isWindows) {
    // `$` 與反引號在 PowerShell 雙引號字串內會被展開，`%` 會被 cmd.exe 展開。
    refuse(options.wrapper, /["%$`\r\n\0]/)
    if (WINDOWS_BARE_PATH.test(options.wrapper)) return `${options.wrapper} codex`
    return `cmd /d /c "${options.wrapper}" codex`
  }
  const quote = (value: string) => {
    refuse(value, /[\r\n\0]/)
    return `'${value.replace(/'/g, `'\\''`)}'`
  }
  return `${quote(options.nodeBin)} ${quote(options.hookScript)} codex`
}
