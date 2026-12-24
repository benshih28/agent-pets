/* global TextDecoder, TextEncoder */
const maxSize = 256 * 1024
const maxHeaderSize = 16 * 1024
const maxSkills = 512
const graphemes = new Intl.Segmenter()
const headerEncoder = new TextEncoder()
const yamlEscapes = {
  0: '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b',
  ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\u0085', _: '\u00a0', L: '\u2028', P: '\u2029',
}
const hexEscapeLengths = { x: 2, u: 4, U: 8 }

export function displayText(text) {
  return text.replace(/[\p{Cc}\p{Bidi_Control}\u200b\u2060\ufeff]/gu, '')
}

function normalizeField(text, limit) {
  const normalized = displayText(text.replace(/[\t-\r\u0085]/g, ' ')).replace(/\s+/g, ' ').trim()
  if (normalized.length <= limit) return normalized
  for (const { index, segment } of graphemes.segment(normalized)) {
    if (index + segment.length > limit) return normalized.slice(0, index).trimEnd()
  }
  return normalized
}

function withoutComment(line) {
  for (let index = line.indexOf('#'); index !== -1; index = line.indexOf('#', index + 1)) {
    if (index === 0 || line[index - 1] === ' ' || line[index - 1] === '\t') return line.slice(0, index).trim()
  }
  return line.trim()
}

function decodeDoubleQuoted(value) {
  let decoded = ''
  let start = 0
  for (let slash = value.indexOf('\\'); slash !== -1; slash = value.indexOf('\\', start)) {
    decoded += value.slice(start, slash)
    const escape = value[slash + 1]
    start = slash + 2
    if (Object.hasOwn(yamlEscapes, escape)) {
      decoded += yamlEscapes[escape]
      continue
    }
    const length = hexEscapeLengths[escape]
    if (!length) return ''
    const digits = value.slice(start, start + length)
    if (digits.length !== length || !/^[0-9a-f]+$/i.test(digits)) return ''
    const codePoint = Number.parseInt(digits, 16)
    if (codePoint > 0x10ffff) return ''
    decoded += String.fromCodePoint(codePoint)
    start += length
  }
  return decoded + value.slice(start)
}

function textScalar(lines) {
  const first = lines[0].trim()
  const continuation = lines.slice(1).map(line => line.trim())
  if (/^[>|](?:[+-][1-9]?|[1-9][+-]?)?$/.test(withoutComment(first))) {
    return continuation.join(' ')
  }
  const value = [first, ...continuation].join(' ')
  if (first.startsWith("'")) {
    return /^'((?:[^']|'')*)'(?:\s+#[\s\S]*)?\s*$/.exec(value)?.[1].replaceAll("''", "'") ?? ''
  }
  if (first.startsWith('"')) {
    const quoted = /^"((?:[^"\\]|\\.)*)"(?:\s+#[\s\S]*)?\s*$/.exec(value)?.[1]
    return quoted === undefined ? '' : decodeDoubleQuoted(quoted)
  }
  return [first, ...continuation].map(withoutComment).join(' ')
}

export async function readDocument(file) {
  if (!file.size || file.size > maxSize) throw new Error('size')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  if (!text.trim() || text.includes('\0')) throw new Error('invalid')
  return text
}

function metadata(text, folder) {
  const { read } = headerEncoder.encodeInto(text, new Uint8Array(maxHeaderSize))
  const prefix = text.slice(0, read)
  const endOfLine = read === text.length ? read : Math.max(prefix.lastIndexOf('\n'), prefix.lastIndexOf('\r')) + 1
  const documentLines = prefix.slice(0, endOfLine).replace(/^\uFEFF/, '').split(/\r\n?|\n/)
  const end = /^---[ \t]*$/.test(documentLines[0])
    ? documentLines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line))
    : -1
  const lines = end > 0 ? documentLines.slice(1, end) : []
  function field(key, limit) {
    const pattern = new RegExp(`^(?:${key}|'${key}'|"${key}")[ \\t]*:`)
    for (const [index, line] of lines.entries()) {
      const match = pattern.exec(line)
      if (!match) continue
      const value = [line.slice(match[0].length)]
      for (let i = index + 1; i < lines.length && (!lines[i].trim() || /^[ \t]/.test(lines[i])); i++) {
        value.push(lines[i])
      }
      return normalizeField(textScalar(value), limit)
    }
    return ''
  }
  return { folder, name: field('name', 128) || normalizeField(folder, 128), description: field('description', 1024) }
}

export async function scanFile(file) {
  if (file.name !== 'SKILL.md') throw new Error('filename')
  let text
  try {
    text = await readDocument(file)
  } catch {
    throw new Error('unreadable')
  }
  const entry = metadata(text, '')
  if (!entry.name) throw new Error('missingName')
  return { entries: [{ ...entry, file, importKind: 'individual' }], single: true, skipped: 0 }
}

export async function scanFolder(files) {
  const documents = new Map()
  let rootDocument = null
  let unsupported = 0
  let flatMarkdown = 0
  for (const file of files) {
    const [root, ...parts] = file.webkitRelativePath.split('/')
    if (!root || root === '.' || root === '..' || parts.at(-1) !== file.name || parts.some(part => !part || part.startsWith('.'))) continue
    if (file.name !== 'SKILL.md') {
      if (parts.length === 1 && /\.md$/i.test(file.name)) flatMarkdown++
      continue
    }
    if (parts.length === 1) {
      rootDocument = [root, file]
    } else if (parts.length === 2) {
      documents.set(parts[0], file)
    } else {
      unsupported++
    }
  }
  const selected = rootDocument ? [rootDocument] : documents
  unsupported += rootDocument ? documents.size : flatMarkdown
  if (selected === documents && documents.size > maxSkills) throw new Error('limit')
  const importKind = rootDocument ? 'individual' : 'root'
  const entries = []
  let skipped = 0
  for (const [folder, file] of selected) {
    try {
      entries.push({ ...metadata(await readDocument(file), folder), file, importKind })
    } catch {
      skipped++
    }
  }
  return { entries, skipped, unsupported, single: Boolean(rootDocument) }
}

export function mergeEntries(previous, scan) {
  if (!scan.entries.length) throw new Error(scan.skipped ? 'unreadable' : 'emptyFolder')
  const replaced = new Set(scan.entries.map(entryKey))
  const individuallyLoaded = new Set(previous.filter(entry => entry.importKind === 'individual').map(entryKey))
  const retained = previous.filter(entry =>
    !replaced.has(entryKey(entry)) && (scan.single || scan.skipped > 0 || entry.importKind !== 'root'))
  const refreshed = scan.entries.map(entry => entry.importKind === 'root' && individuallyLoaded.has(entryKey(entry))
    ? { ...entry, importKind: 'individual' }
    : entry)
  const updated = retained.concat(refreshed)
  if (updated.length > maxSkills) throw new Error('limit')
  return updated
}

function entryKey({ folder, name }) {
  return folder ? `folder:${folder}` : `file:${name}`
}

export function summaryOf(entries) {
  return entries.map(({ name, description, folder, importKind }) => importKind === undefined
    ? { name, description, folder }
    : { name, description, folder, importKind })
}

export function validCatalog(value) {
  return Array.isArray(value) && value.length <= maxSkills && value.every(entry =>
    entry && typeof entry.name === 'string' && typeof entry.description === 'string' && typeof entry.folder === 'string' &&
    (entry.importKind === undefined || entry.importKind === 'root' || entry.importKind === 'individual'))
}
