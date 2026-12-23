// hook 命令列的產生與解讀；不碰檔案，也不知道設定檔長什麼樣子。

const WINDOWS_CMD_LAUNCHER = /^cmd(?:\.exe)?\s+\/d\s+\/c\s+/i

export function shellTokens(command: string): string[] {
  // Minimal POSIX/cmd-tolerant splitter: quotes group, adjacent pieces join (`'a'\\''b'`), and a
  // backslash is literal except for `\\'` outside quotes (the POSIX single-quote escape we emit).
  const tokens: string[] = []
  let current = ''
  let started = false
  let quote: '"' | "'" | null = null
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!
    if (quote) {
      if (char === quote) quote = null
      else current += char
    } else if (char === '"' || char === "'") {
      quote = char
      started = true
    } else if (char === '\\' && command[index + 1] === "'") {
      current += "'"
      started = true
      index += 1
    } else if (/\s/.test(char)) {
      if (started) tokens.push(current)
      current = ''
      started = false
    } else {
      current += char
      started = true
    }
  }
  if (started) tokens.push(current)
  return tokens
}

export function leadingExecutable(command: string): string {
  // `cmd /d /c "<wrapper>"` 只是啟動器；健康檢查要看的是被啟動的 wrapper。
  const trimmed = command.trim().replace(WINDOWS_CMD_LAUNCHER, '')
  if (trimmed.startsWith("'")) {
    // POSIX single quotes; a literal quote is written as '\''.
    let value = ''
    let index = 1
    while (index < trimmed.length) {
      if (trimmed.startsWith("'\\''", index)) { value += "'"; index += 4; continue }
      if (trimmed[index] === "'") return value
      value += trimmed[index]
      index += 1
    }
    return value
  }
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1)
    return end > 0 ? trimmed.slice(1, end) : trimmed.slice(1)
  }
  // A Windows path may contain spaces without quotes; stop at the hook script marker if present.
  const marker = trimmed.search(/\s+["']?[^\s"']*agent-hook/)
  return (marker > 0 ? trimmed.slice(0, marker) : trimmed.split(/\s+/)[0] ?? '').trim()
}

export function escapeCmdQuotedPath(value: string): string {
  if (/["\r\n\0]/.test(value)) throw new Error('Path contains characters that cannot be used in a Windows batch file')
  return value.replace(/%/g, '%%')
}

// Inverse of the __NODE_EXECUTABLE__ substitution in integrations/agent-hook.cmd.
export function nodeExecutableFromHookWrapper(content: string): string | null {
  const match = /^"([^"\r\n]+)" "%SCRIPT_DIR%agent-hook\.mjs"/m.exec(content)
  return match ? match[1]!.replace(/%%/g, '%') : null
}
