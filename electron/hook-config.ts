import * as fsp from 'node:fs/promises'
import {
  ConfigRefusedError,
  type ConfigWriteResult,
  type JsonObject,
  type ParsedJsonConfig,
  isJsonObject,
  parseJsonObjectConfig,
  readConfigTextAsync,
  readJsonObjectConfigAsync,
  serializeJson,
  withConfigConflictRetry,
  writeConfigSafelyAsync,
} from './safe-config-write.ts'
import { leadingExecutable, shellTokens } from './hook-command-line.ts'

// Every function here only ever touches Agent Pets' own entries.

// 讀使用者檔案用的寬鬆形狀：內容可能被改過，欄位一律要先驗證。
type HookEntry = Record<string, unknown>

// 以下是寫出去的嚴格形狀（使用者 dotfile 的外部契約），與 HookEntry 分開，寬鬆型別才不會滲進產生端。
export interface HookCommandHandler {
  type: 'command'
  command: string
  args?: string[]
  /** 秒；只有需要等待寵物回覆的事件才設定。 */
  timeout?: number
  statusMessage?: string
}

export interface HookMatcherEntry {
  hooks: HookCommandHandler[]
  matcher?: string
}

export type AgentHooks<Event extends string> = Record<Event, HookMatcherEntry[]>

// 用 type alias 而非 interface：解構掉 hooks 之後的其餘欄位才能直接當成 JsonObject 傳給 merge。
export type AgentHooksFile<Event extends string> = { hooks: AgentHooks<Event> }

export function agentHooksFor<Event extends string>(
  events: readonly Event[],
  entry: (event: Event) => HookMatcherEntry,
): AgentHooks<Event> {
  // Object.fromEntries 的回傳型別會丟掉鍵的聯集；鍵正是 events 本身，所以這裡的斷言成立。
  return Object.fromEntries(events.map(event => [event, [entry(event)]])) as AgentHooks<Event>
}

// A hook is ours only when one whole command token is exactly the deployed `<home>/.desktop-pet/agent-hook.mjs` (or its `.cmd` wrapper); substring matches never count.
const AGENT_PETS_HOOK_PATH = /(?:^|[\\/])\.desktop-pet[\\/]agent-hook\.(?:mjs|cmd)$/i

/** `command` 與 `args` 展開成的 token；不是 command hook 則為空。 */
function hookTokens(hook: unknown): string[] {
  if (!isJsonObject(hook) || hook.type !== 'command') return []
  const command = typeof hook.command === 'string' ? hook.command : ''
  const args = Array.isArray(hook.args) ? hook.args.filter((arg): arg is string => typeof arg === 'string') : []
  return [...shellTokens(command), ...args]
}

export function isAgentPetsHook(hook: unknown): boolean {
  return hookTokens(hook).some(token => AGENT_PETS_HOOK_PATH.test(token))
}

/** 單一事件底下屬於 Agent Pets 的 handler；看不懂的 group 略過。 */
function* ownHooksInEvent(groups: unknown): Generator<HookEntry> {
  if (!Array.isArray(groups)) return
  for (const group of groups) {
    if (isJsonObject(group) && Array.isArray(group.hooks)) yield* group.hooks.filter(isAgentPetsHook) as HookEntry[]
  }
}

/** 整份設定裡屬於 Agent Pets 的 handler，依檔案順序。 */
function* ownHooks(root: JsonObject): Generator<HookEntry> {
  if (!isJsonObject(root.hooks)) return
  for (const groups of Object.values(root.hooks)) yield* ownHooksInEvent(groups)
}

/** hook 腳本的第一個參數，寫在使用者的設定檔裡。 */
export type HookAgentArgument = 'claude' | 'codex'

/** 有任一 handler 執行 `scriptPaths` 之一，且帶著 `agent` 這個參數。 */
export function rootRunsHook(root: JsonObject, scriptPaths: readonly string[], agent: HookAgentArgument): boolean {
  return [...ownHooks(root)].some(hook => {
    const tokens = hookTokens(hook)
    return tokens.includes(agent) && scriptPaths.some(scriptPath => tokens.includes(scriptPath))
  })
}

// Only the known-bad state from older Windows builds (runtime is Electron's own exe, which recursively launches the app); a different Node.js install is not legacy.
export function isLegacyElectronHook(hook: unknown): boolean {
  if (!isJsonObject(hook)) return false
  const command = typeof hook.command === 'string' ? hook.command.trim() : ''
  if (!command) return false
  const executables = command.match(/[^\\/"\s][^\\/"]*\.exe\b/gi) ?? []
  return executables.some(name => !/^node\.exe$/i.test(name.trim()))
}

interface StrippedHookGroups {
  kept: unknown[]
  /** 第一個含 Agent Pets handler 的 group 在 kept 裡該放回的位置；沒有則為 -1。 */
  ownIndex: number
}

function stripAgentPetsHooks(groups: readonly unknown[]): StrippedHookGroups {
  const kept: unknown[] = []
  let ownIndex = -1
  for (const group of groups) {
    if (!isJsonObject(group) || !Array.isArray(group.hooks)) {
      kept.push(group)
      continue
    }
    const remaining = group.hooks.filter(hook => !isAgentPetsHook(hook))
    const hadOwn = remaining.length !== group.hooks.length
    // Drop a group only when removing our handlers emptied it; keep user groups untouched.
    if (remaining.length > 0 || group.hooks.length === 0) {
      kept.push(hadOwn ? { ...group, hooks: remaining } : group)
    }
    if (hadOwn && ownIndex < 0) ownIndex = kept.length
  }
  return { kept, ownIndex }
}

export function removeAgentPetsHooks(groups: unknown): unknown[] {
  return Array.isArray(groups) ? stripAgentPetsHooks(groups).kept : []
}

function requireHooksObject(filePath: string, root: JsonObject): Record<string, unknown> {
  if (root.hooks === undefined) return {}
  if (!isJsonObject(root.hooks)) {
    throw new ConfigRefusedError('not_object', filePath, `${filePath} has a "hooks" value that is not an object; Agent Pets did not modify it.`)
  }
  return root.hooks
}

function requireEventArray(filePath: string, event: string, value: unknown): unknown[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new ConfigRefusedError('not_object', filePath, `${filePath} has hooks.${event} that is not a list; Agent Pets did not modify it.`)
  }
  return value
}

// 以下 *Text 函式是純函式：(舊內容, 期望項目) → 新內容；null 代表不動檔案，無法安全改寫時丟 ConfigRefusedError。

// An existing group is refreshed in place: Codex keys hook trust by position (`event:group:handler`), so moving ours would make Codex skip every other tool's hooks until re-reviewed.
export function mergeAgentPetsHooksText(
  filePath: string,
  raw: string | null,
  desired: Readonly<Record<string, readonly HookMatcherEntry[]>>,
  defaults: JsonObject = {},
): string {
  const { exists, root } = parseJsonObjectConfig(filePath, raw)
  const base: JsonObject = exists ? root : { ...defaults }
  const hooks = requireHooksObject(filePath, base)
  for (const [event, handlers] of Object.entries(desired)) {
    const { kept, ownIndex } = stripAgentPetsHooks(requireEventArray(filePath, event, hooks[event]))
    kept.splice(ownIndex < 0 ? kept.length : ownIndex, 0, handlers[0])
    hooks[event] = kept
  }
  base.hooks = hooks
  return serializeJson(base)
}

export function removeAgentPetsHooksText(
  filePath: string,
  raw: string | null,
  ownedTopLevel: Record<string, unknown> = {},
): { content: string, emptied: boolean } | null {
  const { exists, root } = parseJsonObjectConfig(filePath, raw)
  if (!exists || !isJsonObject(root.hooks)) return null
  const hooks = root.hooks
  let changed = false
  for (const event of Object.keys(hooks)) {
    const current = hooks[event]
    if (!Array.isArray(current)) continue
    const next = removeAgentPetsHooks(current)
    if (next.length !== current.length || JSON.stringify(next) !== JSON.stringify(current)) changed = true
    if (next.length === 0) delete hooks[event]
    else hooks[event] = next
  }
  if (!changed) return null
  if (Object.keys(hooks).length === 0) delete root.hooks

  for (const [key, value] of Object.entries(ownedTopLevel)) {
    if (root[key] === value) delete root[key]
  }
  return { content: serializeJson(root), emptied: Object.keys(root).length === 0 }
}

// 自動修復與升級看不懂的檔案就略過，不讓啟動流程因此失敗。
function parsedHooks(filePath: string, raw: string | null): { root: JsonObject, hooks: JsonObject } | null {
  let parsed: ParsedJsonConfig
  try {
    parsed = parseJsonObjectConfig(filePath, raw)
  } catch {
    return null
  }
  return parsed.exists && isJsonObject(parsed.root.hooks) ? { root: parsed.root, hooks: parsed.root.hooks } : null
}

export function rewriteAgentPetsHookCommandsText(
  filePath: string,
  raw: string | null,
  rewrite: (hook: HookEntry) => boolean,
): string | null {
  const parsed = parsedHooks(filePath, raw)
  if (!parsed) return null
  let changed = false
  for (const hook of ownHooks(parsed.root)) if (rewrite(hook)) changed = true
  return changed ? serializeJson(parsed.root) : null
}

export interface RequiredHookEntry {
  event: string
  matcher?: string
  /** Seconds. */
  timeout?: number
}

// The existing command/args are reused: a changed Node path is never a reason to rewrite.
// 沒有我們的 hook 時回傳 null；不需改動時原樣回傳 raw。
export function ensureAgentPetsHookEntriesText(
  filePath: string,
  raw: string | null,
  required: readonly RequiredHookEntry[],
): string | null {
  const parsed = parsedHooks(filePath, raw)
  if (!parsed) return null
  const { hooks } = parsed
  const template = ownHooks(parsed.root).next().value
  if (!template) return null

  let changed = false
  for (const entry of required) {
    const current = hooks[entry.event]
    if (current !== undefined && !Array.isArray(current)) continue
    const groups = (current ?? []) as unknown[]
    const owned = [...ownHooksInEvent(groups)]
    if (owned.length === 0) {
      const handler: HookEntry = { type: 'command', command: template.command }
      if (Array.isArray(template.args)) handler.args = [...template.args]
      if (entry.timeout !== undefined) handler.timeout = entry.timeout
      hooks[entry.event] = [...groups, { ...(entry.matcher ? { matcher: entry.matcher } : {}), hooks: [handler] }]
      changed = true
      continue
    }
    if (entry.timeout === undefined) continue
    for (const hook of owned) {
      if (hook.timeout !== entry.timeout) {
        hook.timeout = entry.timeout
        changed = true
      }
    }
  }
  return changed ? serializeJson(parsed.root) : raw
}

export function setJsonKeyText(filePath: string, raw: string | null, key: string, value: unknown): string | null {
  const { root } = parseJsonObjectConfig(filePath, raw)
  if (JSON.stringify(root[key]) === JSON.stringify(value) && key in root) return raw
  root[key] = value
  return serializeJson(root)
}

export function removeJsonKeyText(filePath: string, raw: string | null, key: string, expected: unknown): string | null {
  const { exists, root } = parseJsonObjectConfig(filePath, raw)
  if (!exists || !(key in root) || JSON.stringify(root[key]) !== JSON.stringify(expected)) return null
  delete root[key]
  return serializeJson(root)
}

// 以下是唯一的 IO：讀一次 → 純函式改寫 → 經 safe-config-write 寫回。

export function editConfigFile(
  filePath: string,
  transform: (raw: string | null) => string | null,
  { skipUnreadable = false }: { skipUnreadable?: boolean } = {},
): Promise<ConfigWriteResult | null> {
  return withConfigConflictRetry(filePath, async () => {
    let raw: string | null
    try {
      raw = await readConfigTextAsync(filePath)
    } catch (error) {
      if (skipUnreadable) return null
      throw error
    }
    const next = transform(raw)
    return next === null ? null : writeConfigSafelyAsync(filePath, next, raw)
  })
}

export async function mergeAgentPetsHooksFile(
  filePath: string,
  desired: Readonly<Record<string, readonly HookMatcherEntry[]>>,
  defaults: JsonObject = {},
): Promise<ConfigWriteResult> {
  return (await editConfigFile(filePath, raw => mergeAgentPetsHooksText(filePath, raw, desired, defaults)))!
}

export interface HookRemovalResult {
  status: 'removed' | 'absent' | 'deleted_file'
  path: string
  backupPath: string | null
}

export async function removeAgentPetsHooksFile(
  filePath: string,
  ownedTopLevel: Record<string, unknown> = {},
): Promise<HookRemovalResult> {
  let emptied = false
  const write = await editConfigFile(filePath, raw => {
    const next = removeAgentPetsHooksText(filePath, raw, ownedTopLevel)
    emptied = next?.emptied ?? false
    return next?.content ?? null
  })
  if (!write) return { status: 'absent', path: filePath, backupPath: null }
  if (emptied) {
    // Deleting only a symlink would leave the real target as `{}`, so a symlink is kept as an empty config.
    let isLink = false
    try { isLink = (await fsp.lstat(filePath)).isSymbolicLink() } catch { /* already gone */ }
    if (!isLink) {
      await fsp.rm(filePath, { force: true })
      return { status: 'deleted_file', path: filePath, backupPath: write.backupPath }
    }
  }
  return { status: 'removed', path: filePath, backupPath: write.backupPath }
}

export async function fileHasAgentPetsHooksAsync(filePath: string): Promise<boolean> {
  try {
    return !ownHooks((await readJsonObjectConfigAsync(filePath)).root).next().done
  } catch {
    return false
  }
}

export async function rewriteAgentPetsHookCommands(
  filePath: string,
  rewrite: (hook: HookEntry) => boolean,
): Promise<boolean> {
  return await editConfigFile(filePath, raw => rewriteAgentPetsHookCommandsText(filePath, raw, rewrite), { skipUnreadable: true }) !== null
}

export function ensureAgentPetsHookEntries(filePath: string, required: readonly RequiredHookEntry[]): Promise<ConfigWriteResult | null> {
  return editConfigFile(filePath, raw => ensureAgentPetsHookEntriesText(filePath, raw, required), { skipUnreadable: true })
}

export function setJsonKeyFile(filePath: string, key: string, value: unknown): Promise<ConfigWriteResult> {
  return editConfigFile(filePath, raw => setJsonKeyText(filePath, raw, key, value)) as Promise<ConfigWriteResult>
}

export async function removeJsonKeyFile(filePath: string, key: string, expected: unknown): Promise<HookRemovalResult> {
  const write = await editConfigFile(filePath, raw => removeJsonKeyText(filePath, raw, key, expected))
  return { status: write ? 'removed' : 'absent', path: filePath, backupPath: write?.backupPath ?? null }
}

export function configuredHookExecutableFromRoot(root: JsonObject): string | null {
  for (const { command, args } of ownHooks(root)) {
    if (typeof command === 'string') return Array.isArray(args) ? command : leadingExecutable(command)
  }
  return null
}
