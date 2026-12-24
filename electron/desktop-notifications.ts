import { evictOldest } from '#shared/utils/bounded-map.ts'
import { isRecord } from '#shared/utils/value-guards.ts'
import { Notification } from 'electron'
import type { DesktopPreferences } from '#shared/types/desktop.ts'
import type { AchievementUnlock } from '#shared/types/achievement.ts'
import type { AgentStatusEvent } from './event-server.ts'
import { t } from './i18n.ts'
import { AttentionTracker, type AttentionRequestLike, type AttentionSummary } from './attention-tracker.ts'
import { RecoverableJsonFile } from './storage/json-file.ts'
import {
  aggregateTerminalNotifications,
  classifyNotification,
  NotificationCooldown,
  type NotificationCandidate,
  type NotificationKind,
} from './notification-policy.ts'

type NotificationOutcome =
  | 'shown'
  | 'clicked'
  | 'suppressed-cooldown'
  | 'suppressed-dnd'
  | 'suppressed-disabled'
  | 'suppressed-foreground'
  | 'unsupported'

interface NotificationLogRecord {
  at: number
  kind: NotificationKind
  outcome: NotificationOutcome
  count: number
}

export interface NotificationTarget {
  source: string
  sessionId: string
}

export interface DesktopNotificationServiceOptions {
  logFilePath: string
  getPreferences: () => DesktopPreferences
  isAppFocused: () => boolean
  onNotificationClick: (target?: NotificationTarget) => void
  onAttentionChanged: (summary: AttentionSummary) => void
  batchWindowMs?: number
}

function isLogRecord(record: unknown): record is NotificationLogRecord {
  return isRecord(record) && typeof record.at === 'number' && typeof record.kind === 'string'
    && typeof record.outcome === 'string' && typeof record.count === 'number'
}

const MAX_LOG_RECORDS = 200
const LOG_FLUSH_DELAY_MS = 2_000

export class DesktopNotificationService {
  private readonly options: DesktopNotificationServiceOptions
  private readonly cooldown = new NotificationCooldown()
  private readonly terminalQueue = new Map<string, NotificationCandidate>()
  private readonly batchWindowMs: number
  private batchTimer: ReturnType<typeof setTimeout> | null = null
  private readonly attention = new AttentionTracker()
  private lastAttentionKey = ''
  private attentionTimer: ReturnType<typeof setTimeout> | null = null
  private readonly shown = new Map<string, Notification>()
  private dndMissed = 0
  private readonly logFile: RecoverableJsonFile<NotificationLogRecord[]>
  private unsavedRecords: NotificationLogRecord[] = []
  private logTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: DesktopNotificationServiceOptions) {
    this.options = options
    this.logFile = new RecoverableJsonFile(options.logFilePath, {
      maxBytes: 64 * 1024,
      // 診斷用的滾動紀錄，舊紀錄本來就會被擠掉，單筆看不懂不留備份。
      parse: value => (Array.isArray(value) ? { value: value.filter(isLogRecord), complete: true } : null),
      empty: () => [],
      irregular: 'set-aside',
      unsafeError: () => new Error('Notification log could not be read'),
    })
    this.batchWindowMs = options.batchWindowMs ?? 10_000
  }

  handleEvent(event: AgentStatusEvent): void {
    // Attention is independent of whether a notification is shown: DND / cooldown / focus must not change the tray.
    this.attention.observeEvent(event)
    this.emitAttention()
    const candidate = classifyNotification(event)
    if (!candidate) return

    if (!this.cooldown.take(candidate.key)) {
      this.log(candidate.kind, 'suppressed-cooldown')
      return
    }

    if (candidate.terminal) {
      this.terminalQueue.set(candidate.key, candidate)
      if (!this.batchTimer) {
        this.batchTimer = setTimeout(() => this.flushTerminalQueue(), this.batchWindowMs)
      }
      return
    }

    this.deliver(candidate.title, candidate.body, candidate.kind, 1, candidate.key, candidate.session)
  }

  showAchievement(unlock: AchievementUnlock): void {
    const quality = unlock.tokenQuality === 'exact'
      ? t('achievementTokenExact')
      : unlock.tokenQuality === 'estimated'
        ? t('achievementTokenEstimated')
        : ''
    const description = t(unlock.descriptionKey)
    const body = quality
      ? `${description} · ${t('achievementTokenQuality', { quality })}`
      : description
    this.deliver(
      `${t('achievementUnlocked')} · ${t(unlock.titleKey)}`,
      body,
      'achievement',
      1,
    )
  }

  takeDndMissedCount(): number {
    const missed = this.dndMissed
    this.dndMissed = 0
    return missed
  }

  showDndSummary(missed: number): void {
    this.deliver(t('permission.dndEndedTitle'), t('permission.dndEndedBody', { count: missed }), 'summary', 1)
  }

  setPermissionRequests(requests: ReadonlyArray<AttentionRequestLike>): void {
    this.attention.setRequests(requests)
    this.emitAttention()
  }

  getAttention(): AttentionSummary {
    return this.attention.summary()
  }

  private emitAttention(): void {
    const summary = this.attention.summary()
    if (this.attentionTimer) clearTimeout(this.attentionTimer)
    const expiresIn = this.attention.nextExpiryIn()
    this.attentionTimer = expiresIn === null ? null : setTimeout(() => this.emitAttention(), expiresIn)
    const key = `${summary.permission}/${summary.external}/${summary.input}`
    if (key === this.lastAttentionKey) return
    this.lastAttentionKey = key
    this.options.onAttentionChanged(summary)
  }

  destroy(): void {
    if (this.batchTimer) clearTimeout(this.batchTimer)
    this.batchTimer = null
    if (this.attentionTimer) clearTimeout(this.attentionTimer)
    this.attentionTimer = null
    this.terminalQueue.clear()
    for (const notification of this.shown.values()) {
      try { notification.close() } catch { /* already gone */ }
    }
    this.shown.clear()
    this.flushLog()
  }

  private flushTerminalQueue(): void {
    this.batchTimer = null
    const candidates = [...this.terminalQueue.values()]
    this.terminalQueue.clear()
    if (candidates.length === 0) return

    const message = aggregateTerminalNotifications(candidates)
    this.deliver(message.title, message.body, candidates[0].kind, candidates.length)
  }

  private deliver(
    title: string,
    body: string,
    kind: NotificationKind,
    count: number,
    key?: string,
    target?: NotificationTarget,
  ): void {
    const preferences = this.options.getPreferences()
    if (!preferences.notificationsEnabled) {
      this.log(kind, 'suppressed-disabled', count)
      return
    }
    if (preferences.dndEnabled) {
      this.dndMissed += count
      this.log(kind, 'suppressed-dnd', count)
      return
    }
    if (this.options.isAppFocused()) {
      this.log(kind, 'suppressed-foreground', count)
      return
    }
    if (!Notification.isSupported()) {
      this.log(kind, 'unsupported', count)
      return
    }

    try {
      if (key) {
        try { this.shown.get(key)?.close() } catch { /* already gone */ }
      }
      const notification = new Notification({ title, body, silent: true })
      if (key) this.shown.set(key, notification)
      evictOldest(this.shown, 200)
      notification.on('click', () => {
        this.log(kind, 'clicked', count)
        this.options.onNotificationClick(target ? { ...target } : undefined)
      })
      notification.show()
      this.log(kind, 'shown', count)
    } catch {
      this.log(kind, 'unsupported', count)
    }
  }

  private log(kind: NotificationKind, outcome: NotificationOutcome, count = 1): void {
    this.unsavedRecords = [...this.unsavedRecords, { at: Date.now(), kind, outcome, count }].slice(-MAX_LOG_RECORDS)
    if (!this.logTimer) {
      this.logTimer = setTimeout(() => this.flushLog(), LOG_FLUSH_DELAY_MS)
      this.logTimer.unref?.()
    }
  }

  private flushLog(): void {
    if (this.logTimer) clearTimeout(this.logTimer)
    this.logTimer = null
    if (this.unsavedRecords.length === 0) return
    try {
      this.logFile.write([...this.logFile.get(), ...this.unsavedRecords].slice(-MAX_LOG_RECORDS))
      this.unsavedRecords = []
    } catch {
      // Diagnostic only: a bad userData directory must never break event ingestion.
    }
  }
}
