import { isAgentState, type AgentStatusEvent } from '#shared/types/agent.ts'
import {
  XP_POLICY_VERSION,
  type ProgressionAward,
  type ProgressionLedgerEntry,
} from '#shared/types/progression.ts'
import { storedKey } from '#shared/utils/session-key.ts'
import { asInteger, changedCount, type SchemaStep, type SqliteStore } from '../storage/sqlite.ts'
import {
  activeTimeAwards,
  activitySessionKeys,
  advanceActivity,
  advanceStreak,
  completionAwards,
  completionSessionKeys,
  type AwardFact,
  type SessionActivity,
  type StreakState,
} from './rules.ts'

interface ProgressRow extends StreakState {
  petId: string
  totalXp: number
  longestStreak: number
  updatedAt: number
}

interface ProgressionTablesOptions {
  now: () => number
  localDate: (timestamp: number) => string
}

export class ProgressionTables {
  private readonly database: SqliteStore
  private readonly now: () => number
  private readonly localDate: (timestamp: number) => string

  constructor(database: SqliteStore, options: ProgressionTablesOptions) {
    this.database = database
    this.now = options.now
    this.localDate = options.localDate
  }

  schemaSteps(): SchemaStep[] {
    return [
      {
        version: 1,
        name: 'progression-v1',
        checksum: XP_POLICY_VERSION,
        up: () => {
          this.database.exec(`
            CREATE TABLE IF NOT EXISTS pets (
              pet_id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              sprite_id TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              is_default INTEGER NOT NULL CHECK(is_default IN (0, 1)),
              archived_at INTEGER
            );
            CREATE TABLE IF NOT EXISTS pet_progress (
              pet_id TEXT PRIMARY KEY REFERENCES pets(pet_id),
              total_xp INTEGER NOT NULL DEFAULT 0 CHECK(total_xp >= 0),
              current_streak INTEGER NOT NULL DEFAULT 0 CHECK(current_streak >= 0),
              longest_streak INTEGER NOT NULL DEFAULT 0 CHECK(longest_streak >= 0),
              last_active_local_date TEXT,
              updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS xp_ledger (
              ledger_id TEXT PRIMARY KEY,
              pet_id TEXT NOT NULL REFERENCES pets(pet_id),
              event_id TEXT,
              rule_id TEXT NOT NULL,
              idempotency_key TEXT NOT NULL UNIQUE,
              amount INTEGER NOT NULL CHECK(amount > 0),
              occurred_at INTEGER NOT NULL,
              local_date TEXT NOT NULL,
              metadata_json TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_xp_ledger_pet_date
              ON xp_ledger(pet_id, local_date);
            CREATE TABLE IF NOT EXISTS xp_session_activity (
              session_key TEXT PRIMARY KEY,
              active_ms INTEGER NOT NULL DEFAULT 0 CHECK(active_ms >= 0),
              awarded_points INTEGER NOT NULL DEFAULT 0 CHECK(awarded_points >= 0),
              last_state TEXT NOT NULL,
              last_seen_at INTEGER NOT NULL
            );
          `)
        },
      },
      {
        // v2 scopes idempotency to each pet; otherwise one pet's first completion consumes the daily reward of every other pet.
        version: 2,
        name: 'progression-pet-idempotency',
        checksum: `${XP_POLICY_VERSION}-pet-idempotency`,
        up: () => {
          this.database.prepare(`
            UPDATE xp_ledger
            SET idempotency_key = pet_id || ':' || idempotency_key
            WHERE idempotency_key NOT LIKE pet_id || ':%'
          `).run()
        },
      },
      {
        version: 3,
        name: 'progression-activity-last-seen-index',
        checksum: `${XP_POLICY_VERSION}-activity-index`,
        up: () => {
          this.database.exec('CREATE INDEX IF NOT EXISTS idx_xp_session_activity_seen ON xp_session_activity(last_seen_at)')
        },
      },
    ]
  }

  insertPet(petId: string, isDefault: boolean): void {
    const now = this.now()
    this.database.prepare(`
      INSERT OR IGNORE INTO pets(pet_id, name, sprite_id, created_at, is_default)
      VALUES (?, ?, ?, ?, ?)
    `).run(petId, petId, petId, now, isDefault ? 1 : 0)
    this.database.prepare(`
      INSERT OR IGNORE INTO pet_progress(pet_id, updated_at)
      VALUES (?, ?)
    `).run(petId, now)
  }

  readProgress(petId: string): ProgressRow {
    const row = this.database.prepare(`
      SELECT pet_id, total_xp, current_streak, longest_streak, last_active_local_date, updated_at
      FROM pet_progress WHERE pet_id = ?
    `).get(petId)
    return {
      petId,
      totalXp: Math.max(0, asInteger(row?.total_xp)),
      currentStreak: Math.max(0, asInteger(row?.current_streak)),
      longestStreak: Math.max(0, asInteger(row?.longest_streak)),
      ...(typeof row?.last_active_local_date === 'string' ? { lastActiveLocalDate: row.last_active_local_date } : {}),
      updatedAt: asInteger(row?.updated_at, this.now()),
    }
  }

  applyEvent(petId: string, event: AgentStatusEvent, occurredAt: number): ProgressionAward[] {
    return this.database.transaction(() => {
      const awards: ProgressionAward[] = []
      this.applyActivity(petId, event, occurredAt, awards)
      if (event.state === 'success') this.applyCompletion(petId, event, occurredAt, awards)
      return awards
    })
  }

  pruneActivity(cutoff: number, limit: number): number {
    return changedCount(this.database.prepare(`
      DELETE FROM xp_session_activity WHERE session_key IN (
        SELECT session_key FROM xp_session_activity WHERE last_seen_at < ? LIMIT ?
      )
    `).run(cutoff, limit))
  }

  recentLedger(petId: string, limit: number): ProgressionLedgerEntry[] {
    return this.database.prepare(`
      SELECT rule_id, amount, occurred_at FROM xp_ledger
      WHERE pet_id = ? ORDER BY occurred_at DESC, ledger_id DESC LIMIT ?
    `).all(petId, limit).map(row => ({
      ruleId: String(row.rule_id).slice(0, 64),
      amount: Math.max(0, asInteger(row.amount)),
      occurredAt: Math.max(0, asInteger(row.occurred_at)),
    }))
  }

  xpOn(petId: string, date: string): number {
    const row = this.database.prepare(
      'SELECT COALESCE(SUM(amount), 0) AS total FROM xp_ledger WHERE pet_id = ? AND local_date = ?',
    ).get(petId, date)
    return Math.max(0, asInteger(row?.total))
  }

  hasClaimed(petId: string, key: string): boolean {
    return Boolean(this.database.prepare(
      'SELECT 1 AS present FROM xp_ledger WHERE pet_id = ? AND idempotency_key = ? LIMIT 1',
    ).get(petId, `${petId}:${key}`))
  }

  totalsOn(petId: string, dates: readonly string[]): { activeDays: number; total: number } {
    const row = this.database.prepare(`
      SELECT COUNT(DISTINCT local_date) AS days, COALESCE(SUM(amount), 0) AS total
      FROM xp_ledger WHERE pet_id = ? AND local_date IN (${dates.map(() => '?').join(', ')})
    `).get(petId, ...dates)
    return { activeDays: asInteger(row?.days), total: asInteger(row?.total) }
  }

  reset(): number {
    return this.database.transaction(() => {
      const removed = changedCount(this.database.prepare('DELETE FROM xp_ledger').run())
      this.database.prepare('DELETE FROM xp_session_activity').run()
      this.database.prepare(`
        UPDATE pet_progress
        SET total_xp = 0, current_streak = 0, longest_streak = 0, last_active_local_date = NULL, updated_at = ?
      `).run(this.now())
      return removed
    })
  }

  private applyActivity(petId: string, event: AgentStatusEvent, occurredAt: number, awards: ProgressionAward[]): void {
    const sessionKey = storedKey(activitySessionKeys(event, petId), key => this.readActivity(key) !== null)
    const activity = advanceActivity(this.readActivity(sessionKey), event.state, occurredAt)
    this.writeActivity(sessionKey, activity)
    let awardedPoints = activity.awardedPoints
    for (const fact of activeTimeAwards(sessionKey, activity)) {
      if (this.award(petId, fact, occurredAt, awards)) awardedPoints += fact.amount
    }
    if (awardedPoints !== activity.awardedPoints) {
      this.database.prepare(
        'UPDATE xp_session_activity SET awarded_points = ? WHERE session_key = ?',
      ).run(awardedPoints, sessionKey)
    }
  }

  private applyCompletion(petId: string, event: AgentStatusEvent, occurredAt: number, awards: ProgressionAward[]): void {
    const date = this.localDate(occurredAt)
    const known = this.database.prepare('SELECT 1 FROM xp_ledger WHERE idempotency_key = ?')
    const sessionKey = storedKey(completionSessionKeys(event), key => known.get(`${petId}:completed:${key}`) !== undefined)
    for (const fact of completionAwards(sessionKey, date, event.source)) {
      this.award(petId, fact, occurredAt, awards)
    }
    const streak = advanceStreak(this.readProgress(petId), date, event.source)
    if (!streak) return
    if (streak.award) this.award(petId, streak.award, occurredAt, awards)
    this.database.prepare(`
      UPDATE pet_progress
      SET current_streak = ?,
          longest_streak = MAX(longest_streak, ?),
          last_active_local_date = ?,
          updated_at = ?
      WHERE pet_id = ?
    `).run(streak.currentStreak, streak.currentStreak, streak.lastActiveLocalDate, occurredAt, petId)
  }

  // total_xp 只在這裡、且只在 ledger 真的新增一列時累加，所以永遠等於 SUM(amount)。
  private award(petId: string, fact: AwardFact, occurredAt: number, awards: ProgressionAward[]): boolean {
    const inserted = changedCount(this.database.prepare(`
      INSERT OR IGNORE INTO xp_ledger(
        ledger_id, pet_id, event_id, rule_id, idempotency_key, amount, occurred_at, local_date, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `${petId}:${fact.ruleId}:${fact.key}`,
      petId,
      fact.eventId ?? null,
      fact.ruleId,
      `${petId}:${fact.key}`,
      fact.amount,
      occurredAt,
      this.localDate(occurredAt),
      fact.metadata ? JSON.stringify(fact.metadata) : null,
    ))
    if (inserted === 0) return false

    this.database.prepare(`
      UPDATE pet_progress
      SET total_xp = total_xp + ?, updated_at = ?
      WHERE pet_id = ?
    `).run(fact.amount, occurredAt, petId)
    awards.push({ ruleId: fact.ruleId, amount: fact.amount })
    return true
  }

  private readActivity(sessionKey: string): SessionActivity | null {
    const row = this.database.prepare(`
      SELECT active_ms, awarded_points, last_state, last_seen_at
      FROM xp_session_activity WHERE session_key = ?
    `).get(sessionKey)
    if (!row || !isAgentState(row.last_state)) return null
    return {
      activeMs: Math.max(0, asInteger(row.active_ms)),
      awardedPoints: Math.max(0, asInteger(row.awarded_points)),
      lastState: row.last_state,
      lastSeenAt: Math.max(0, asInteger(row.last_seen_at)),
    }
  }

  private writeActivity(sessionKey: string, activity: SessionActivity): void {
    this.database.prepare(`
      INSERT INTO xp_session_activity(session_key, active_ms, awarded_points, last_state, last_seen_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_key) DO UPDATE SET
        active_ms = excluded.active_ms,
        awarded_points = excluded.awarded_points,
        last_state = excluded.last_state,
        last_seen_at = excluded.last_seen_at
    `).run(
      sessionKey,
      activity.activeMs,
      activity.awardedPoints,
      activity.lastState,
      activity.lastSeenAt,
    )
  }
}
