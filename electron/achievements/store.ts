import { evaluateAchievements, type AchievementUnlock } from '#shared/types/achievement.ts'
import type { ProgressionSnapshot } from '#shared/types/progression.ts'
import type { AgentStatusEvent } from '#shared/types/agent.ts'
import { MAX_TOKEN_COUNT } from '../event-normalizer.ts'
import { storedKey } from '#shared/utils/session-key.ts'
import { asInteger, changedCount, type SchemaStep, type SqliteStore } from '../storage/sqlite.ts'
import {
  evaluationContext,
  planEvent,
  planLocalUsage,
  planReconciled,
  unlockFor,
  type AchievementCompletedSessionFact,
  type AchievementCounts,
  type Calendar,
  type CompletionFact,
  type LocalTokenSyncResult,
  type LocalTokenUsageFact,
  type TokenFact,
  type UnlockRecord,
} from './rules.ts'

const LOCAL_TOKEN_TOTAL_KEY = 'local_token_total'
const GROWTH_RESET_AT_KEY = 'growth_reset_at'
const LOCAL_TOKEN_COMPACT_BATCH = 5_000

interface AchievementTablesOptions extends Calendar {
  now: () => number
}

export class AchievementTables {
  private readonly database: SqliteStore
  private readonly now: () => number
  private readonly calendar: Calendar

  constructor(database: SqliteStore, { now, localDate, localHour }: AchievementTablesOptions) {
    this.database = database
    this.now = now
    this.calendar = { localDate, localHour }
  }

  applyEvent(
    event: AgentStatusEvent,
    petId: string,
    occurredAt: number,
    progression?: ProgressionSnapshot,
  ): AchievementUnlock[] {
    return this.database.transaction(() => {
      const plan = planEvent(event, petId, occurredAt, this.calendar)
      const completed = plan.completion !== null && this.addCompletion(plan.completion)
      const tokenRecorded = plan.token !== null && this.addTokens(plan.token)
      if (!completed && !tokenRecorded) return []
      return this.evaluateAndUnlock(petId, occurredAt, plan.nightOwl, progression)
    })
  }

  reconcile(
    facts: readonly AchievementCompletedSessionFact[],
    resetAt: number,
    progressionForPet?: (petId: string) => ProgressionSnapshot | undefined,
  ): AchievementUnlock[] {
    return this.database.transaction(() => {
      const touchedPets = new Map<string, { occurredAt: number; nightOwl: boolean }>()
      for (const fact of facts) {
        const plan = planReconciled(fact, resetAt, this.now, this.calendar)
        if (!plan || !this.addCompletion(plan.completion)) continue
        const { petId, completedAt } = plan.completion
        const previous = touchedPets.get(petId)
        touchedPets.set(petId, {
          occurredAt: Math.max(previous?.occurredAt ?? 0, completedAt),
          nightOwl: Boolean(previous?.nightOwl) || plan.nightOwl,
        })
      }

      const unlocks: AchievementUnlock[] = []
      for (const petId of touchedPets.keys()) this.recomputeCounters(petId)
      for (const [petId, context] of touchedPets) {
        unlocks.push(...this.evaluateAndUnlock(petId, context.occurredAt, context.nightOwl, progressionForPet?.(petId)))
      }
      return unlocks
    })
  }

  // Keyed by stable source id so rescans are idempotent (a grown streamed message adds only the difference). Account-level, not per pet.
  syncLocalUsage(
    records: readonly LocalTokenUsageFact[],
    compactBefore: number,
    now: number,
  ): LocalTokenSyncResult {
    return this.database.transaction(() => {
      let delta = 0
      for (const record of records) {
        const fact = planLocalUsage(record, now, compactBefore)
        if (!fact) continue
        const existing = this.database.prepare(
          'SELECT total_tokens FROM local_token_usage WHERE token_event_id = ?',
        ).get(fact.key)
        const change = fact.total - Math.max(0, asInteger(existing?.total_tokens))
        if (change === 0) continue
        if (existing) {
          this.database.prepare(
            'UPDATE local_token_usage SET total_tokens = ?, occurred_at = ? WHERE token_event_id = ?',
          ).run(fact.total, fact.occurredAt, fact.key)
        } else {
          this.database.prepare(`
            INSERT INTO local_token_usage(token_event_id, adapter_id, occurred_at, total_tokens)
            VALUES (?, ?, ?, ?)
          `).run(fact.key, fact.adapterId, fact.occurredAt, fact.total)
        }
        delta += change
      }
      if (delta !== 0) {
        this.database.prepare(`
          INSERT INTO achievement_metadata(key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = MIN(?, MAX(0, CAST(value AS INTEGER) + ?))
        `).run(LOCAL_TOKEN_TOTAL_KEY, Math.max(0, Math.min(MAX_TOKEN_COUNT, delta)), MAX_TOKEN_COUNT, delta)
      }
      // Pruning is safe only because undated log lines inherit the previous real timestamp, never the file mtime (which would resurrect pruned rows).
      this.deleteLocalUsageBatch(compactBefore)
      return { changed: delta !== 0 }
    })
  }

  evaluateNow(petId: string, progression?: ProgressionSnapshot): AchievementUnlock[] {
    return this.database.transaction(() => this.evaluateAndUnlock(petId, this.now(), false, progression))
  }

  readCounts(petId: string, localDate: string): AchievementCounts {
    const counters = this.database.prepare(`
      SELECT completed_sessions, token_rows, token_estimated, token_total
      FROM pet_counters WHERE pet_id = ?
    `).get(petId)
    const today = this.database.prepare(
      'SELECT sessions_completed FROM daily_completions WHERE pet_id = ? AND local_date = ?',
    ).get(petId, localDate)
    const adapters = this.database.prepare(
      'SELECT COUNT(*) AS total FROM adapter_usage WHERE pet_id = ?',
    ).get(petId)
    const activeDays = this.database.prepare(
      'SELECT COUNT(*) AS total FROM active_days WHERE pet_id = ?',
    ).get(petId)
    const localTokens = this.database.prepare(
      'SELECT value FROM achievement_metadata WHERE key = ?',
    ).get(LOCAL_TOKEN_TOTAL_KEY)
    return {
      completedSessions: Math.max(0, asInteger(counters?.completed_sessions)),
      completedSessionsToday: Math.max(0, asInteger(today?.sessions_completed)),
      tokenRows: asInteger(counters?.token_rows),
      tokenEstimated: asInteger(counters?.token_estimated),
      petTokens: Math.max(0, asInteger(counters?.token_total)),
      localTokens: Math.max(0, asInteger(localTokens?.value)),
      adapterCount: Math.max(0, asInteger(adapters?.total)),
      activeDays: Math.max(0, asInteger(activeDays?.total)),
    }
  }

  unlockRecords(petId: string): UnlockRecord[] {
    return this.database.prepare(`
      SELECT achievement_id, version, unlocked_at, token_quality
      FROM achievement_unlocks
      WHERE pet_id = ?
      ORDER BY unlocked_at ASC
    `).all(petId).map(row => ({
      achievementId: row.achievement_id,
      unlockedAt: asInteger(row.unlocked_at),
      tokenQuality: row.token_quality,
    }))
  }

  readGrowthResetAt(): number {
    const value = Number(this.database.prepare('SELECT value FROM achievement_metadata WHERE key = ?').get(GROWTH_RESET_AT_KEY)?.value)
    return Number.isFinite(value) && value > 0 ? value : 0
  }

  reset(resetAt: number, beforeCommit?: () => void): void {
    this.database.transaction(() => {
      this.database.exec(`
        DELETE FROM completed_sessions;
        DELETE FROM daily_completions;
        DELETE FROM active_days;
        DELETE FROM adapter_usage;
        DELETE FROM token_usage;
        DELETE FROM achievement_unlocks;
        DELETE FROM pet_counters;
        DELETE FROM local_token_usage;
      `)
      this.database.prepare(`
        INSERT INTO achievement_metadata(key, value) VALUES (?, '0')
        ON CONFLICT(key) DO UPDATE SET value = '0'
      `).run(LOCAL_TOKEN_TOTAL_KEY)
      this.database.prepare(`
        INSERT INTO achievement_metadata(key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(GROWTH_RESET_AT_KEY, String(resetAt))
      beforeCommit?.()
    })
  }

  compactLocalUsage(before: number): number {
    let removed = 0
    for (;;) {
      const step = this.deleteLocalUsageBatch(before)
      removed += step
      if (step < LOCAL_TOKEN_COMPACT_BATCH) return removed
    }
  }

  schemaSteps(): SchemaStep[] {
    return [
      {
        always: () => {
          this.database.exec(`
            CREATE TABLE IF NOT EXISTS completed_sessions(
              session_key TEXT PRIMARY KEY,
              pet_id TEXT NOT NULL,
              local_date TEXT NOT NULL,
              adapter_id TEXT NOT NULL,
              completed_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS daily_completions(
              pet_id TEXT NOT NULL,
              local_date TEXT NOT NULL,
              sessions_completed INTEGER NOT NULL CHECK(sessions_completed >= 0),
              PRIMARY KEY(pet_id, local_date)
            );
            CREATE TABLE IF NOT EXISTS active_days(
              pet_id TEXT NOT NULL,
              local_date TEXT NOT NULL,
              PRIMARY KEY(pet_id, local_date)
            );
            CREATE TABLE IF NOT EXISTS adapter_usage(
              pet_id TEXT NOT NULL,
              adapter_id TEXT NOT NULL,
              PRIMARY KEY(pet_id, adapter_id)
            );
            CREATE TABLE IF NOT EXISTS token_usage(
              token_event_id TEXT PRIMARY KEY,
              pet_id TEXT NOT NULL,
              adapter_id TEXT NOT NULL,
              occurred_at INTEGER NOT NULL,
              input_tokens INTEGER NOT NULL CHECK(input_tokens >= 0),
              output_tokens INTEGER NOT NULL CHECK(output_tokens >= 0),
              quality TEXT NOT NULL CHECK(quality IN ('estimated', 'exact'))
            );
            CREATE TABLE IF NOT EXISTS achievement_unlocks(
              pet_id TEXT NOT NULL,
              achievement_id TEXT NOT NULL,
              version INTEGER NOT NULL CHECK(version > 0),
              unlocked_at INTEGER NOT NULL,
              token_quality TEXT NOT NULL CHECK(token_quality IN ('none', 'estimated', 'exact')),
              notified_at INTEGER,
              PRIMARY KEY(pet_id, achievement_id, version)
            );
            CREATE INDEX IF NOT EXISTS idx_achievement_unlocks_pet
              ON achievement_unlocks(pet_id, unlocked_at);
          `)
        },
      },
      {
        version: 1,
        name: 'achievements-v1',
        up: () => {},
      },
      {
        version: 2,
        name: 'achievements-pet-counters',
        up: () => {
          this.database.exec(`
            CREATE INDEX IF NOT EXISTS idx_token_usage_pet ON token_usage(pet_id);
            CREATE INDEX IF NOT EXISTS idx_completed_sessions_pet ON completed_sessions(pet_id);
            CREATE TABLE IF NOT EXISTS pet_counters(
              pet_id TEXT PRIMARY KEY,
              completed_sessions INTEGER NOT NULL DEFAULT 0,
              token_rows INTEGER NOT NULL DEFAULT 0,
              token_estimated INTEGER NOT NULL DEFAULT 0,
              token_total INTEGER NOT NULL DEFAULT 0
            );
          `)
          const pets = this.database.prepare(`
            SELECT pet_id FROM completed_sessions UNION SELECT pet_id FROM token_usage
          `).all()
          for (const row of pets) this.recomputeCounters(String(row.pet_id))
        },
      },
      {
        always: () => {
          this.database.exec(`
            CREATE TABLE IF NOT EXISTS local_token_usage(
              token_event_id TEXT PRIMARY KEY,
              adapter_id TEXT NOT NULL,
              occurred_at INTEGER NOT NULL,
              total_tokens INTEGER NOT NULL CHECK(total_tokens >= 0)
            );
            CREATE INDEX IF NOT EXISTS idx_local_token_usage_occurred ON local_token_usage(occurred_at);
            CREATE TABLE IF NOT EXISTS achievement_metadata(
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL
            );
          `)
        },
      },
      {
        version: 3,
        name: 'achievements-local-token-ledger',
        up: () => {},
      },
    ]
  }

  /** 寫入一次完成；session_key 已存在時什麼都不動。 */
  private addCompletion(fact: CompletionFact): boolean {
    const known = this.database.prepare('SELECT 1 FROM completed_sessions WHERE session_key = ?')
    const sessionKey = storedKey(fact.sessionKeys, key => known.get(key) !== undefined)
    const inserted = changedCount(this.database.prepare(`
      INSERT OR IGNORE INTO completed_sessions(
        session_key, pet_id, local_date, adapter_id, completed_at
      ) VALUES (?, ?, ?, ?, ?)
    `).run(sessionKey, fact.petId, fact.localDate, fact.adapterId, fact.completedAt)) > 0
    if (!inserted) return false
    this.bumpCounters(fact.petId, 1, 0, 0, 0)
    this.database.prepare(`
      INSERT INTO daily_completions(pet_id, local_date, sessions_completed)
      VALUES (?, ?, 1)
      ON CONFLICT(pet_id, local_date) DO UPDATE SET
        sessions_completed = daily_completions.sessions_completed + 1
    `).run(fact.petId, fact.localDate)
    this.database.prepare(
      'INSERT OR IGNORE INTO active_days(pet_id, local_date) VALUES (?, ?)',
    ).run(fact.petId, fact.localDate)
    this.database.prepare(
      'INSERT OR IGNORE INTO adapter_usage(pet_id, adapter_id) VALUES (?, ?)',
    ).run(fact.petId, fact.adapterId)
    return true
  }

  private addTokens(fact: TokenFact): boolean {
    const inserted = changedCount(this.database.prepare(`
      INSERT OR IGNORE INTO token_usage(
        token_event_id, pet_id, adapter_id, occurred_at, input_tokens, output_tokens, quality
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(fact.key, fact.petId, fact.adapterId, fact.occurredAt, fact.input, fact.output, fact.quality)) > 0
    if (inserted) {
      this.bumpCounters(fact.petId, 0, 1, fact.quality === 'estimated' ? 1 : 0, fact.input + fact.output)
    }
    return inserted
  }

  private deleteLocalUsageBatch(before: number): number {
    return changedCount(this.database.prepare(`
      DELETE FROM local_token_usage WHERE rowid IN (
        SELECT rowid FROM local_token_usage WHERE occurred_at < ? LIMIT ?
      )
    `).run(before, LOCAL_TOKEN_COMPACT_BATCH))
  }

  private evaluateAndUnlock(
    petId: string,
    occurredAt: number,
    nightOwlCompletion: boolean,
    progression?: ProgressionSnapshot,
  ): AchievementUnlock[] {
    const counts = this.readCounts(petId, this.calendar.localDate(occurredAt))
    const unlocks: AchievementUnlock[] = []
    // 同一次判定解鎖的共用一個時間；逐項讀時鐘會讓顯示順序取決於有沒有剛好跨過一毫秒。
    const unlockedAt = this.now()
    for (const evaluation of evaluateAchievements(evaluationContext(counts, nightOwlCompletion, progression))) {
      const unlock = unlockFor(petId, evaluation, unlockedAt)
      if (!unlock) continue
      const inserted = changedCount(this.database.prepare(`
        INSERT OR IGNORE INTO achievement_unlocks(
          pet_id, achievement_id, version, unlocked_at, token_quality, notified_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(petId, unlock.achievementId, unlock.version, unlock.unlockedAt, unlock.tokenQuality, unlock.unlockedAt)) > 0
      if (inserted) unlocks.push(unlock)
    }
    return unlocks
  }

  private bumpCounters(petId: string, completed: number, tokenRows: number, tokenEstimated: number, tokenTotal: number): void {
    this.database.prepare(`
      INSERT INTO pet_counters(pet_id, completed_sessions, token_rows, token_estimated, token_total)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(pet_id) DO UPDATE SET
        completed_sessions = completed_sessions + excluded.completed_sessions,
        token_rows = token_rows + excluded.token_rows,
        token_estimated = token_estimated + excluded.token_estimated,
        token_total = token_total + excluded.token_total
    `).run(petId, completed, tokenRows, tokenEstimated, tokenTotal)
  }

  private recomputeCounters(petId: string): void {
    this.database.prepare(`
      INSERT INTO pet_counters(pet_id, completed_sessions, token_rows, token_estimated, token_total)
      SELECT ?,
             (SELECT COUNT(*) FROM completed_sessions WHERE pet_id = ?),
             COUNT(*),
             COALESCE(SUM(quality = 'estimated'), 0),
             COALESCE(SUM(input_tokens), 0) + COALESCE(SUM(output_tokens), 0)
      FROM token_usage WHERE pet_id = ?
      ON CONFLICT(pet_id) DO UPDATE SET
        completed_sessions = excluded.completed_sessions,
        token_rows = excluded.token_rows,
        token_estimated = excluded.token_estimated,
        token_total = excluded.token_total
    `).run(petId, petId, petId)
  }
}
