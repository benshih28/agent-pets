/** Public Agent Pets Plugin Host API, apiVersion 1. Successful calls return values directly. */
export type PluginErrorCode =
  | 'not_permitted' | 'rate_limited' | 'invalid_request' | 'too_large' | 'timeout'
  | 'host_not_allowed' | 'disabled' | 'queue_full' | 'duplicate' | 'not_found'
  | 'too_many_enabled' | 'host_unavailable' | 'too_many_redirects' | 'secret_unavailable'
  | 'secret_not_found' | 'settings_invalid' | 'schedule_invalid' | 'agent_status_unavailable' | 'denied'
  | 'port_inventory_unavailable' | 'entry_stale' | 'not_openable' | 'process_protected'

export interface PluginCodedError extends Error {
  code: PluginErrorCode
}

export interface PluginFeedInput {
  title: string
  body: string
  link?: string
  icon?: string
  priority?: 'low' | 'normal'
  ttlMs?: number
  dedupeKey?: string
}

export interface PluginFeedResult {
  itemId: string
  delivery: 'bubble' | 'center'
}

export interface PluginLocalizedText {
  'zh-TW': string
  'en-US': string
}

export interface PluginPanelViewContribution {
  entry: string
  title: PluginLocalizedText
  preferredSize?: {
    width: number
    height: number
  }
}

export interface PluginCommandContribution {
  id: string
  title: PluginLocalizedText
}

export type PetMotionName = 'idle' | 'waving' | 'jumping' | 'failed' | 'waiting' | 'running' | 'review' | 'walk' | 'sleep'

export interface PetMotionOverride {
  /** 0–63, and below the spritesheet's row count. */
  row: number
  /** 1–16, and no more than the spritesheet's column count. */
  frames?: number
  /** 1–16 values; each is clamped to 60–3000 ms. */
  frameDurations?: number[]
}

export interface PluginSkinContribution {
  id: string
  displayName: PluginLocalizedText
  spritesheet: string
  kind: 'person' | 'animal'
  /** Any motion can be overridden; invalid or out-of-atlas entries fall back to the built-in motion. */
  behaviorManifest?: Partial<Record<PetMotionName, PetMotionOverride>>
}

export type PluginEventSourceState = 'thinking' | 'tool-running' | 'idle' | 'done' | 'error'

export interface PluginEventSourceContribution {
  family: string
  displayName: PluginLocalizedText
}

export interface PluginEventSourceEvent {
  sessionId: string
  state: PluginEventSourceState
}

export interface PluginSettingDefinition {
  type: 'string' | 'number' | 'boolean'
  title?: PluginLocalizedText | string
  enum?: Array<string | number | boolean>
  maxLength?: number
  minimum?: number
  maximum?: number
  format?: 'secret'
  default?: string | number | boolean
}

export interface PluginSettingsSchema {
  type: 'object'
  properties: Record<string, PluginSettingDefinition>
}

/** sRGB colour string: #hex, rgb()/rgba(), hsl()/hsla() or oklch(). No url(), var(), calc() or named colours. */
export type PluginPanelThemeColor = string
export type PluginPanelThemeMode = 'light' | 'dark'
export type PluginPanelThemeFit = 'cover' | 'contain' | 'tile'
export type PluginPanelThemePosition =
  | 'center' | 'top' | 'bottom' | 'left' | 'right'
  | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'

export interface PluginPanelThemeColors {
  bg: PluginPanelThemeColor
  surface: PluginPanelThemeColor
  surface2: PluginPanelThemeColor
  text: PluginPanelThemeColor
  textSecondary: PluginPanelThemeColor
  textMuted: PluginPanelThemeColor
  accent: PluginPanelThemeColor
  accentText: PluginPanelThemeColor
  onAccent: PluginPanelThemeColor
  border: PluginPanelThemeColor
  surfaceWarm?: PluginPanelThemeColor
  surfaceSage?: PluginPanelThemeColor
  surfaceSageSoft?: PluginPanelThemeColor
  surfaceOff?: PluginPanelThemeColor
  textFaint?: PluginPanelThemeColor
  accentHover?: PluginPanelThemeColor
  accentGlow?: PluginPanelThemeColor
  accentTrack?: PluginPanelThemeColor
  accentOnHover?: PluginPanelThemeColor
  sage?: PluginPanelThemeColor
  sageDeep?: PluginPanelThemeColor
  sageDark?: PluginPanelThemeColor
  sageTrack?: PluginPanelThemeColor
  borderSoft?: PluginPanelThemeColor
  /** @deprecated 1.12.0: accepted for compatibility and ignored; no surface reads it. */
  borderOnAccent?: PluginPanelThemeColor
  dangerText?: PluginPanelThemeColor
  successText?: PluginPanelThemeColor
  warnText?: PluginPanelThemeColor
  scrim?: PluginPanelThemeColor
  /** Opaque informational (blue) text; OKLCH hue 200–290°. Defaults to the built-in value for the mode. */
  infoText?: PluginPanelThemeColor
  /** Opaque shadow colour, relative luminance ≤ 0.05. Defaults to the built-in value for the mode. */
  shadow?: PluginPanelThemeColor
  /** Opaque glass highlight colour, relative luminance ≥ 0.7. Defaults to white. */
  highlight?: PluginPanelThemeColor
}

export interface PluginPanelThemeOverlay { color: PluginPanelThemeColor; opacity: number }
export interface PluginPanelThemeGradientStop { color: PluginPanelThemeColor; at: number }

export type PluginPanelThemeBackground =
  | { type: 'solid' }
  | { type: 'gradient'; kind: 'linear'; angle?: number; stops: PluginPanelThemeGradientStop[] }
  | { type: 'gradient'; kind: 'radial'; position?: PluginPanelThemePosition; stops: PluginPanelThemeGradientStop[] }
  | {
      type: 'image'
      /** Package-relative .png or .webp path. */
      src: string
      fit?: PluginPanelThemeFit
      position?: PluginPanelThemePosition
      opacity?: number
      blur?: number
      overlay: PluginPanelThemeOverlay
    }

export interface PluginPanelThemeUserImage {
  allowed: true
  fit?: PluginPanelThemeFit
  overlay: PluginPanelThemeOverlay
}

/** Colours of the pet's status pill only (bubbles, permission UI and state dots stay built-in). */
export interface PluginPanelThemePetStatus {
  /** Alpha 0.85–1. */
  background: PluginPanelThemeColor
  text: PluginPanelThemeColor
  /** Alpha 0.08–1. Default: text at alpha 0.18. */
  border?: PluginPanelThemeColor
  /** Default: mix(text, opaque background, 0.25). */
  textMuted?: PluginPanelThemeColor
  /** Default: the mode's accent. */
  quotaFill?: PluginPanelThemeColor
  /** Alpha 0.1–1. Default: text at alpha 0.18. */
  quotaTrack?: PluginPanelThemeColor
  /** Below 50% remaining. Default: the built-in amber, moved toward text until it reaches 3:1. */
  quotaWarn?: PluginPanelThemeColor
}

export interface PluginPanelThemeModeDefinition {
  colors: PluginPanelThemeColors
  background?: PluginPanelThemeBackground
  userImage?: PluginPanelThemeUserImage
  petStatus?: PluginPanelThemePetStatus
}

export interface PluginPanelThemeFontFace {
  id: string
  /** Package-relative .woff2 path. */
  src: string
  weight?: 400 | 600 | 700
  style?: 'normal' | 'italic'
}

export interface PluginPanelThemeContribution {
  id: string
  displayName: PluginLocalizedText
  description?: PluginLocalizedText
  fonts?: PluginPanelThemeFontFace[]
  typography?: { body?: string[]; heading?: string[]; scale?: number }
  shape?: { radiusSm?: number; radiusMd?: number; radiusLg?: number }
  modes: Partial<Record<PluginPanelThemeMode, PluginPanelThemeModeDefinition>>
}

export interface PluginContributions {
  feed?: boolean
  reaction?: boolean
  settings?: PluginSettingsSchema
  panelView?: PluginPanelViewContribution
  commands?: PluginCommandContribution[]
  tray?: { commands: string[] }
  badge?: boolean
  skins?: PluginSkinContribution[]
  eventSource?: PluginEventSourceContribution
  panelThemes?: PluginPanelThemeContribution[]
}

export interface PetStatusChange {
  petId: string
  name: string
  agentFamily: 'codex' | 'claude-code' | 'opencode' | null
  previousState: string
  visibleState: string
  dnd: boolean
  at: number
}

export interface NetRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'
  headers?: Record<string, string>
  body?: string
}

export interface NetResponse {
  status: number
  headers: Partial<Record<'content-type' | 'etag' | 'last-modified' | 'retry-after', string>>
  body: string
  isBase64Encoded?: true
}

export interface PluginSettings {
  [key: string]: string | number | boolean
}

export type PluginJsonValue = string | number | boolean | null | PluginJsonValue[] | { [key: string]: PluginJsonValue }

/** Public theme tokens (apiVersion 1). Names and value formats are stable; new tokens may be added. */
export type PluginThemeToken =
  | '--ap-bg' | '--ap-surface' | '--ap-surface-2'
  | '--ap-text' | '--ap-text-secondary' | '--ap-text-muted'
  | '--ap-accent' | '--ap-accent-hover' | '--ap-accent-text' | '--ap-on-accent'
  | '--ap-border' | '--ap-border-soft' | '--ap-focus'
  | '--ap-danger' | '--ap-success' | '--ap-warn' | '--ap-info'
  | '--ap-scrim' | '--ap-shadow' | '--ap-highlight'
  | '--ap-radius-sm' | '--ap-radius-md' | '--ap-radius-lg'
  | '--ap-font-body' | '--ap-font-heading' | '--ap-font-scale'

/**
 * The theme the user currently sees. Colours are `rgb(R G B / A)`, radii `Npx`, font lists contain only local and
 * generic families, `--ap-font-scale` is a unitless number. Identical for every plugin; no ids, images or paths.
 */
export interface PluginThemeSnapshot {
  readonly apiVersion: 1
  readonly mode: 'light' | 'dark'
  readonly tokens: Readonly<Record<PluginThemeToken, string>>
}

/** Read and follow the active theme. No permission required. */
export interface PluginThemeApi {
  /**
   * Read the current theme snapshot. Rejects: invalid_request, disabled.
   * Example: `const { mode, tokens } = await api.theme.get()`
   */
  get(): Promise<PluginThemeSnapshot>
  /**
   * Subscribe to theme or light/dark changes. Events are coalesced (one per 100 ms burst) and never repeat the previous
   * snapshot. Returns an unsubscribe function. Throws coded error immediately: invalid_request.
   * Example: `const off = api.theme.onDidChange(theme => api.log.info(theme.mode))`
   */
  onDidChange(callback: (theme: PluginThemeSnapshot) => void): () => void
}

/** One TCP listening socket. Render `processName` with textContent: any program can choose its own name. */
export interface LocalPortEntry {
  /** Opaque token for `ports.openInBrowser` and `ports.terminate`. Valid for 30 seconds from the `ports.list` call and only for the plugin that received it. */
  id: string
  /** 1–65535. */
  port: number
  /** `loopback` is 127.0.0.0/8 or ::1, `all` is every interface, `other` is a specific address. The address itself is never given. */
  bind: 'loopback' | 'all' | 'other'
  /** Sanitized executable name, at most 64 characters. Never a path or command line. `null` for other users' processes. */
  processName: string | null
  /** `null` for other users' processes. */
  pid: number | null
  ownedByCurrentUser: boolean
  /** Set when the port is forwarded by WSL or a container runtime. */
  via: 'wsl' | 'container' | null
  /** Process start time in epoch milliseconds. `null` for other users' processes or when the system does not report it. */
  startedAt: number | null
  /** Host-maintained id of a known system service, for example `airplay-receiver`. */
  knownService: string | null
}

export interface LocalPortSnapshot {
  entries: LocalPortEntry[]
  /** True when more than 512 listeners exist and the list was cut. */
  truncated: boolean
  capturedAt: number
  /** `experimental` on Linux. */
  platformSupport: 'stable' | 'experimental'
}

/** Token totals. Needs Agent Pets 1.15.2 and `permissions.usage`. */
export type PluginUsageQuery =
  /** Local dates `YYYY-MM-DD`, both included, at most 366 days. */
  | { grain: 'day'; from: string; to: string }
  /** Epoch milliseconds, at most 48 hours. Returns every whole hour that overlaps `[from, to)`. */
  | { grain: 'hour'; from: number; to: number }

export interface PluginUsageTokens {
  agent: 'claude' | 'codex' | 'opencode'
  /** A public model name, `other` for any other name, or `unknown` when none was recorded. */
  model: string
  /** The four numbers do not overlap. */
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface PluginUsageResult {
  /** The app's current local date. */
  today: string
  timeZone: string
  /** Hourly numbers are complete from this time on (epoch milliseconds); earlier usage exists only per day. */
  hourSince: number
  /** `date` for the `day` grain, `startAt` (epoch milliseconds) for the `hour` grain. Sorted by time, agent and model. */
  rows: Array<PluginUsageTokens & ({ date: string } | { startAt: number })>
}

export interface PluginQuotaWindow {
  /** `session`, `weekly`, or `other-1`, `other-2` … in the order of this reading; do not store the numbers. */
  id: string
  usedPercent: number
  remainingPercent: number
  resetsAt?: string
  /** Length of the window in minutes; absent when the service does not say. */
  windowMinutes?: number
  overage?: boolean
}

/** All times are ISO 8601 strings. */
export interface PluginQuotaResult {
  updatedAt: string
  providers: Array<{
    agent: 'claude' | 'codex'
    windows: PluginQuotaWindow[]
    fetchedAt?: string
    /** The windows are the last good reading, kept after a failure. */
    stale?: boolean
    errorKind?: 'not-signed-in' | 'expired' | 'timeout' | 'rate-limited' | 'unavailable'
  }>
}

export type PluginTurnOutcome = 'success' | 'error' | 'interrupted'

export interface PluginTurn {
  seq: number
  agent: 'claude' | 'codex' | 'opencode' | 'other'
  outcome: PluginTurnOutcome
  /** Epoch milliseconds, or `null` when the start was not seen. */
  startedAt: number | null
  endedAt: number
}

export interface PluginTurnCursor { epoch: string; after: number }

export interface PluginTurnResult {
  /** Different each time the app starts. */
  epoch: string
  /** Turns were missed when `cursor.after < oldestSeq - 1`. */
  oldestSeq: number
  latestSeq: number
  rows: PluginTurn[]
}

/** More agents may be added; ignore the ones you do not know. */
export type PluginSkillAgent = 'claude' | 'codex' | 'gemini' | 'opencode'

export interface PluginSkillPlace {
  /** A label such as `~/.agents/skills` or `$CODEX_HOME/skills`, not a path you can open. */
  directory: string
  /** Where the skill folder is below `directory`, always with `/`; empty for `directory` itself. */
  path: string
}

export interface PluginSkill {
  /** A title. Not unique and not an identifier. */
  name: string
  description: string | null
  /** At least one. A link and its target are one skill with two locations. */
  locations: Array<PluginSkillPlace & {
    /** Agents that list a skill with this place and format, and the name they use. Not proof that the agent is installed or the skill is enabled. Can be empty. */
    agents: Array<{ agent: PluginSkillAgent; name: string }>
  }>
}

export interface PluginSkillResult {
  skills: PluginSkill[]
  /** Skills that exist but could not be read or understood; an empty `path` means the whole directory. */
  unread: PluginSkillPlace[]
  /** A scan limit was reached, so the list is incomplete. */
  truncated: boolean
}

/** The same five groups are available in the Worker and on the panel page. `usage.list`, `quota.get`, `turns.list` and `skills.list` each accept 30 calls per minute, counted across both. */
export interface PluginHostDataApi {
  usage: {
    /**
     * Read token totals. Requires permissions.usage.
     * Rejects: invalid_request, rate_limited, host_unavailable, disabled, not_permitted.
     * Example: `const { rows } = await api.usage.list({ grain: 'day', from: '2026-12-01', to: '2026-12-23' })`
     */
    list(query: PluginUsageQuery): Promise<PluginUsageResult>
    /**
     * Called without data when usage changed, at most once every 5 seconds. Subscribe first, then read. Returns an unsubscribe function.
     * Throws coded errors immediately: invalid_request; in the Worker also not_permitted.
     */
    onChange(callback: () => void): () => void
  }
  quota: {
    /**
     * Read quota percentages. Requires permissions.quota. Plugins cause at most one refresh every 5 minutes.
     * Rejects: invalid_request, rate_limited, disabled, not_permitted.
     */
    get(): Promise<PluginQuotaResult>
    /** Like `usage.onChange`, at most once per second. */
    onChange(callback: () => void): () => void
  }
  turns: {
    /**
     * Read the last 100 finished turns, or only those after a cursor. Requires permissions.turns.
     * Rejects: invalid_request, rate_limited, disabled, not_permitted.
     * Example: `const { epoch, latestSeq } = await api.turns.list(); await api.turns.list({ epoch, after: latestSeq })`
     */
    list(cursor?: PluginTurnCursor): Promise<PluginTurnResult>
    /** Like `usage.onChange`, at most once per second. */
    onChange(callback: () => void): () => void
  }
  skills: {
    /**
     * List the skills in the user's skill folders. Requires permissions.skills, which cannot be combined with network or links.
     * Read again when you need it; there is no change event.
     * Rejects: invalid_request, rate_limited, host_unavailable, disabled, not_permitted.
     * Example: `const { skills } = await api.skills.list()`
     */
    list(): Promise<PluginSkillResult>
  }
  locale: {
    /** The app language. No permission required. Rejects: invalid_request, disabled. */
    get(): Promise<'zh-TW' | 'en-US'>
    onDidChange(callback: (locale: 'zh-TW' | 'en-US') => void): () => void
  }
}

export interface AgentPetsPluginApi {
  agent: {
    /**
     * Publish an observe-only status in this plugin's separate status list. Requires contributes.eventSource.
     * Only { sessionId, state } is accepted; session ids cannot be reused after terminal state. This never enters Agent events.
     * Rejects: invalid_request, rate_limited, not_permitted, disabled.
     * Example: `await api.agent.emit({ sessionId: 'build-1', state: 'thinking' })`
     */
    emit(event: PluginEventSourceEvent): Promise<{ accepted: true }>
  }
  feed: {
    /**
     * Show a feed item. Requires contributes.feed. The success value identifies the item and delivery path.
     * Rejects: invalid_request, host_not_allowed, rate_limited, queue_full, duplicate, disabled, not_permitted.
     * Example: `await api.feed.notify({ title: 'Build done', body: 'The build passed.' })`
     */
    notify(item: PluginFeedInput): Promise<PluginFeedResult>
  }
  badge: {
    /**
     * Set or clear the status badge beside this plugin's target pet. Requires contributes.badge.
     * Text is limited to six Unicode code points; updates are limited to once per second.
     * Rejects: invalid_request, rate_limited, disabled, not_permitted.
     * Example: `await api.badge.set({ text: 'OK', tone: 'info' }); await api.badge.set(null)`
     */
    set(badge: { text: string; tone?: 'neutral' | 'info' | 'warning' } | null): Promise<{ set: boolean }>
  }
  pet: {
    /**
     * Ask a pet for a short reaction. Requires contributes.reaction; unavailable during DND.
     * Rejects: invalid_request, rate_limited, queue_full, not_found, disabled, not_permitted.
     * Example: `await api.pet.react('happy', { ttlMs: 4000 })`
     */
    react(reaction: 'happy' | 'curious' | 'thinking' | 'surprised' | 'encouraging', options?: { petId?: string; ttlMs?: number }): Promise<{ accepted: true }>
    /**
     * Read the current sanitized Agent status snapshot. Requires permissions.agentStatus.
     * Rejects: not_permitted, agent_status_unavailable, disabled.
     * Example: `const pets = await api.pet.status()`
     */
    status(): Promise<PetStatusChange[]>
    /**
     * Subscribe to sanitized status changes. Requires permissions.agentStatus; changes are coalesced for one second per pet.
     * Throws coded errors immediately: not_permitted, invalid_request. Returns an unsubscribe function.
     * Example: `const off = api.pet.onStatusChange(change => api.log.info(change.visibleState))`
     */
    onStatusChange(callback: (change: PetStatusChange) => void): () => void
  }
  net: {
    /**
     * Make a bounded HTTPS request to a declared or user-approved public host. Requires permissions.network.
     * Rejects: invalid_request, host_not_allowed, too_many_redirects, timeout, too_large, rate_limited, disabled, not_permitted.
     * Example: `const response = await api.net.fetch('https://api.example.com/status')`
     */
    fetch(url: string, options?: NetRequestOptions): Promise<NetResponse>
    /**
     * Ask the user to add one public DNS host to the plugin's network grant. Requires network.userGranted.
     * Rejects: invalid_request, rate_limited, denied, host_not_allowed, disabled, not_permitted.
     * Example: `await api.net.requestHost('api.example.com', 'Read issue updates')`
     */
    requestHost(host: string, reason: string): Promise<{ granted: true; host: string }>
  }
  ports: {
    /**
     * List local TCP listening ports. Requires permissions.localPorts, which cannot be combined with network or links.
     * At most 12 calls per minute per plugin.
     * Rejects: not_permitted, rate_limited, port_inventory_unavailable, disabled, invalid_request.
     * Example: `const { entries } = await api.ports.list()`
     */
    list(): Promise<LocalPortSnapshot>
  }
  secrets: {
    /**
     * Read a secret declared in permissions.secrets and saved by the user in the plugin panel.
     * Rejects: not_permitted, secret_unavailable, secret_not_found, disabled.
     * Example: `const token = await api.secrets.get('githubToken')`
     */
    get(key: string): Promise<string>
  }
  settings: {
    /**
     * Read the user's non-secret settings; secret-format fields are omitted. Requires contributes.settings.
     * Rejects: not_permitted, settings_invalid, disabled.
     * Example: `const settings = await api.settings.get()`
     */
    get(): Promise<PluginSettings>
    /**
     * Subscribe to settings saved by the user in the plugin panel. Secret additions, updates, and clears also trigger
     * the callback, but the callback value contains only non-secret settings. Call api.secrets.get(key) to read a declared secret.
     * Returns an unsubscribe function. Throws coded error immediately: invalid_request.
     * Example: `api.settings.onChange(value => api.log.info(value.repository))`
     */
    onChange(callback: (settings: PluginSettings) => void): () => void
  }
  schedule: {
    /**
     * Run a callback periodically. Requires permissions.schedule. Effective interval is the greatest of the requested,
     * manifest, and user minimums. At most 16 schedules per plugin; a tick is skipped while the previous run is still pending.
     * Throws coded errors immediately: not_permitted, schedule_invalid.
     * Example: `const cancel = api.schedule.every(300, refresh)`
     */
    every(seconds: number, callback: () => void): () => void
  }
  storage: {
    /**
     * Read one JSON-compatible value from this plugin's private storage. Requires permissions.storage.
     * `disabled` can be temporary: the storage file could not be read just now. Try again later.
     * Rejects: invalid_request, too_large, disabled, not_permitted. Example: `const result = await api.storage.get('etag')`
     */
    get(key: string): Promise<{ found: boolean; value: unknown }>
    /**
     * Save one JSON-compatible value in this plugin's private storage. Requires permissions.storage.
     * Rejects: invalid_request, too_large, disabled, not_permitted. Example: `await api.storage.set('etag', 'abc')`
     */
    set(key: string, value: unknown): Promise<{ stored: true }>
    /**
     * Remove one key from this plugin's private storage. Requires permissions.storage.
     * Rejects: invalid_request, disabled, not_permitted. Example: `await api.storage.remove('etag')`
     */
    remove(key: string): Promise<{ removed: boolean }>
  }
  log: {
    /**
     * Write a diagnostic entry visible in the plugin panel. Never log credentials or private user data.
     * Rejects: invalid_request, too_large, disabled. Example: `await api.log.info('Started')`
     */
    info(...values: unknown[]): Promise<{ logged: true }>
    /**
     * Write a warning visible in the plugin panel. Never log credentials or private user data.
     * Rejects: invalid_request, too_large, disabled. Example: `await api.log.warn('Retrying')`
     */
    warn(...values: unknown[]): Promise<{ logged: true }>
    /**
     * Write an error diagnostic visible in the plugin panel. Never log credentials or private user data.
     * Rejects: invalid_request, too_large, disabled. Example: `await api.log.error('Request failed')`
     */
    error(...values: unknown[]): Promise<{ logged: true }>
  }
  commands: {
    /**
     * Subscribe to declared commands triggered by the user from this plugin panel or Tray.
     * Throws invalid_request for an invalid callback. Plugins cannot invoke commands themselves.
     * Example: `const off = api.commands.onInvoke(id => api.log.info('Command', id))`
     */
    onInvoke(callback: (commandId: string) => void): () => void
  }
  ui: {
    /**
     * Send a JSON message to this plugin's open panel page. Requires contributes.panelView.
     * Messages are limited to 256 KB and 20 per second per plugin and direction. When the panel is closed,
     * the message is dropped and the successful result is `{ delivered: false }`.
     * Rejects: invalid_request, too_large, rate_limited, disabled. Example: `await api.ui.postMessage({ type: 'refresh' })`
     */
    postMessage(data: PluginJsonValue): Promise<{ delivered: boolean }>
    /**
     * Receive JSON messages sent by this plugin's open panel page. Returns an unsubscribe function.
     * Example: `const off = api.ui.onMessage(message => api.log.info(message.type))`
     */
    onMessage(callback: (data: PluginJsonValue) => void): () => void
  }
  theme: PluginThemeApi
  usage: PluginHostDataApi['usage']
  quota: PluginHostDataApi['quota']
  turns: PluginHostDataApi['turns']
  skills: PluginHostDataApi['skills']
  locale: PluginHostDataApi['locale']
}

/** API exposed by `window.agentPetsPlugin` inside a contributed panel page. */
export interface AgentPetsPluginPanelApi {
  feed: { notify(item: PluginFeedInput): Promise<PluginFeedResult> }
  pet: { status(): Promise<PetStatusChange[]> }
  storage: {
    get(key: string): Promise<{ found: boolean; value: unknown }>
    set(key: string, value: unknown): Promise<{ stored: true }>
    remove(key: string): Promise<{ removed: boolean }>
  }
  settings: { get(): Promise<PluginSettings> }
  log: {
    info(...values: unknown[]): Promise<{ logged: true }>
    warn(...values: unknown[]): Promise<{ logged: true }>
    error(...values: unknown[]): Promise<{ logged: true }>
  }
  net: { fetch(url: string, options?: NetRequestOptions): Promise<NetResponse> }
  links: {
    /**
     * Open a declared HTTPS host in the system browser. Requires permissions.links and a current trusted click or keyboard activation.
     * Rejects: invalid_request, host_not_allowed, denied, rate_limited, host_unavailable, disabled, not_permitted.
     */
    openExternal(url: string): Promise<{ opened: true }>
  }
  ports: {
    /** Same as the Worker API. */
    list(): Promise<LocalPortSnapshot>
    /**
     * Open `http://127.0.0.1:<port>/` (or `http://[::1]:<port>/`) of one of the user's own loopback or all-interface services.
     * Requires permissions.localPorts.openInBrowser and a current trusted click or keyboard activation; the address is built by the host.
     * At most 5 calls per minute per plugin.
     * Rejects: denied, not_permitted, invalid_request, entry_stale, not_openable, rate_limited, port_inventory_unavailable, host_unavailable, disabled.
     */
    openInBrowser(id: string): Promise<{ opened: true }>
    /**
     * Ask to end the program that holds a port. Requires permissions.localPorts.terminate and a current trusted click or keyboard activation.
     * The host shows its own confirmation dialog every time (default button: Cancel) and asks a second time before force-ending a program that did not exit within 3 seconds.
     * Results: `terminated`; `still_listening` (the program ended or survived but something still listens on the port, for example a cluster worker); `cancelled` (the user said no); `gone` (the program was already gone).
     * At most 10 calls per minute per plugin and one open dialog at a time (a second call rejects with rate_limited). After three consecutive cancels every call rejects with denied for 10 minutes without a dialog.
     * Rejects: denied, not_permitted, invalid_request, entry_stale, process_protected, rate_limited, port_inventory_unavailable, host_unavailable, disabled.
     */
    terminate(id: string): Promise<{ result: 'terminated' | 'still_listening' | 'cancelled' | 'gone' }>
  }
  ui: {
    postMessage(data: PluginJsonValue): Promise<{ delivered: boolean }>
    onMessage(callback: (data: PluginJsonValue) => void): () => void
  }
  /** Same as the Worker API. The page also receives every token as a CSS custom property on `<html>`, updated live. */
  theme: PluginThemeApi
  usage: PluginHostDataApi['usage']
  quota: PluginHostDataApi['quota']
  turns: PluginHostDataApi['turns']
  skills: PluginHostDataApi['skills']
  locale: PluginHostDataApi['locale']
}

declare global {
  /** The API passed to a plugin's `activate(api)` function. */
  type AgentPetsPlugin = AgentPetsPluginApi
  interface Window {
    /** The restricted API exposed inside the plugin's panelView page. */
    agentPetsPlugin: AgentPetsPluginPanelApi
  }
}
