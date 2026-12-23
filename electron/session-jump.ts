import { agentSessionKey } from '#shared/utils/session-key.ts'
import { evictOldest } from '#shared/utils/bounded-map.ts'
import { isIntegrationTestEvent, type AgentStatusEvent } from '#shared/types/agent.ts'
import { windowsExecutablesFor, type HostAppId } from '#shared/types/host-app.ts'
import type { SessionJumpAction, SessionJumpResult } from '#shared/types/session-jump.ts'
import { resolveHostBundleId } from './host-app.ts'
import { SlidingWindowLimiter } from './sliding-window-limiter.ts'
import type { WindowsActivationResult } from './windows-window-activator.ts'
import { isShellSafePath, isUsableProjectPath, verifyProjectDirectory, type DirectoryProbe } from './project-directory.ts'
import type { SessionJumpContext } from './session-jump-context.ts'
import { SESSION_REMOVE_MS } from '#shared/utils/session-lifecycle.ts'

// Project path and bundle id stay in main-process memory only; the renderer names a session by source + session id.
// Trust boundary: hook events and generic /v1/events callers share one token, so a token holder can pose as a hook.
// Nothing here relies on the event being "really" from a hook: only allowlisted apps can be activated,
// every action needs a user click, and folders are only revealed (never opened).

const MAX_ENTRIES = 200
const MAX_AGE_MS = SESSION_REMOVE_MS
const RATE_WINDOW_MS = 10_000
const RATE_LIMIT_PER_ACTION = 5
interface JumpEntry {
  adapterId?: string
  app?: HostAppId
  bundleId?: string
  projectPath?: string
  lastSeenAt: number
}

export interface SessionJumpDependencies extends DirectoryProbe {
  now?: () => number
  getPreferences(): { sessionJumpEnabled: boolean; sessionJumpSwitchAppEnabled: boolean }
  activateBundle(bundleId: string): Promise<void>
  /** 未提供時 win32 視為不支援。 */
  activateWindowsApp?(executables: ReadonlyArray<string>): Promise<WindowsActivationResult>
  // Never "opens": LaunchServices treats document packages (.xcodeproj, .rtfd, ...) as documents and would launch
  // their app with attacker-chosen content.
  revealDirectory(directory: string): void
  writeClipboard(text: string): Promise<void>
}

export class SessionJumpService {
  private readonly entries = new Map<string, JumpEntry>()
  private readonly limiters = new Map<SessionJumpAction, SlidingWindowLimiter>()
  private readonly now: () => number
  private readonly deps: SessionJumpDependencies

  constructor(deps: SessionJumpDependencies) {
    this.deps = deps
    this.now = deps.now ?? Date.now
  }

  record(event: AgentStatusEvent, context?: SessionJumpContext): void {
    if (isIntegrationTestEvent(event)) return
    const key = agentSessionKey(event)
    if (event.state === 'offline') {
      this.entries.delete(key)
      return
    }
    const previous = this.entries.get(key)
    const reportedPath = context?.projectPath
    const projectPath = isUsableProjectPath(reportedPath, this.deps.platform) ? reportedPath : previous?.projectPath
    const app = event.host?.app ?? previous?.app
    const bundleId = event.host ? context?.bundleId : previous?.bundleId
    this.entries.delete(key)
    this.entries.set(key, {
      ...(event.adapterId ? { adapterId: event.adapterId } : {}),
      ...(app ? { app } : {}),
      ...(bundleId ? { bundleId } : {}),
      ...(projectPath ? { projectPath } : {}),
      lastSeenAt: this.now(),
    })
    evictOldest(this.entries, MAX_ENTRIES)
  }

  clear(): void {
    this.entries.clear()
  }

  switchTarget(key: string): string | null {
    if (this.deps.platform !== 'darwin' && this.deps.platform !== 'win32') return null
    const entry = this.entry(key)
    // Defence in depth only: a token holder can still claim a built-in source; the allowlist in resolveHostBundleId is the real boundary.
    if (!entry || !entry.adapterId || entry.adapterId === 'generic-http') return null
    if (this.deps.platform === 'win32') return windowsExecutablesFor(entry.app).length > 0 ? entry.app ?? null : null
    return resolveHostBundleId(entry.app, entry.bundleId)
  }

  // Returns false (the caller opens the Sessions tab instead) whenever it did not switch.
  async switchFromNotification(target: { source: string; sessionId: string }): Promise<boolean> {
    const key = agentSessionKey(target)
    if (!this.switchTarget(key)) return false
    return (await this.run('switch-app', key)).ok
  }

  async run(action: SessionJumpAction, key: string): Promise<SessionJumpResult> {
    const preferences = this.deps.getPreferences()
    if (!preferences.sessionJumpEnabled) return { ok: false, error: 'disabled' }
    if (action === 'switch-app' && !preferences.sessionJumpSwitchAppEnabled) return { ok: false, error: 'disabled' }
    if (!this.take(action)) return { ok: false, error: 'rate_limited' }
    const entry = this.entry(key)
    if (!entry) return { ok: false, error: 'unknown_session' }

    switch (action) {
      case 'switch-app': {
        if (this.deps.platform === 'win32') return this.switchWindowsApp(key, entry)
        if (this.deps.platform !== 'darwin') return { ok: false, error: 'unsupported' }
        const bundleId = this.switchTarget(key)
        if (!bundleId) return { ok: false, error: 'unavailable' }
        try {
          await this.deps.activateBundle(bundleId)
          return { ok: true }
        } catch {
          return { ok: false, error: 'failed' }
        }
      }
      case 'show-folder': {
        const directory = await verifyProjectDirectory(entry.projectPath, this.deps)
        if (!directory) return { ok: false, error: 'unavailable' }
        try {
          this.deps.revealDirectory(directory)
          return { ok: true }
        } catch {
          return { ok: false, error: 'failed' }
        }
      }
      case 'copy-path': {
        // The user pastes this without seeing it, often into a shell: only a shell-safe, existing, non-bundle
        // directory reaches the clipboard, so a forged event cannot plant `/tmp/a;curl evil|sh`.
        const projectPath = entry.projectPath
        if (!projectPath || !isShellSafePath(projectPath, this.deps.platform)) return { ok: false, error: 'unavailable' }
        if (!(await verifyProjectDirectory(projectPath, this.deps))) return { ok: false, error: 'unavailable' }
        try {
          await this.deps.writeClipboard(projectPath)
          return { ok: true }
        } catch {
          return { ok: false, error: 'failed' }
        }
      }
    }
  }

  private async switchWindowsApp(key: string, entry: JumpEntry): Promise<SessionJumpResult> {
    const activate = this.deps.activateWindowsApp
    if (!activate) return { ok: false, error: 'unsupported' }
    if (!this.switchTarget(key)) return { ok: false, error: 'unavailable' }
    try {
      const result = await activate(windowsExecutablesFor(entry.app))
      if (result === 'activated') return { ok: true }
      return { ok: false, error: result === 'not_found' ? 'unavailable' : 'failed' }
    } catch {
      return { ok: false, error: 'failed' }
    }
  }

  private entry(key: string): JumpEntry | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (this.now() - entry.lastSeenAt > MAX_AGE_MS) {
      this.entries.delete(key)
      return undefined
    }
    return entry
  }

  private take(action: SessionJumpAction): boolean {
    let limiter = this.limiters.get(action)
    if (!limiter) {
      limiter = new SlidingWindowLimiter(RATE_WINDOW_MS, RATE_LIMIT_PER_ACTION)
      this.limiters.set(action, limiter)
    }
    return limiter.consume(this.now(), RATE_LIMIT_PER_ACTION).allowed
  }
}
