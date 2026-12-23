// 版本清單與冪等修補。version、name 與 SQL 效果是既有資料庫的契約。
import type { SchemaStep, SqliteStore } from '../storage/sqlite.ts'
import type { AchievementCompletedSessionFact } from '../achievements/rules.ts'
import {
  forEachCompletedSession,
  rebuildEventDailyStats,
  rebuildModelStats,
  rebuildSessionCompletions,
  rebuildSessionUsage,
} from './aggregates.ts'
import { LOCAL_USAGE_CUTOFF_KEY } from './metadata.ts'
import type { SessionSearchIndex } from './search-index.ts'
import { LOCAL_USAGE_PET_ID, digest, historySessionPk, localUsageKeySource, safeText } from './values.ts'

export function historySchemaSteps(
  database: SqliteStore,
  searchIndex: SessionSearchIndex,
  localDate: (timestamp: number) => string,
): SchemaStep[] {
  return [
    {
      version: 1,
      name: 'history-v1',
      up: () => {
        database.exec(`
            CREATE TABLE IF NOT EXISTS events (
              event_id TEXT PRIMARY KEY,
              source_event_id TEXT,
              schema_version INTEGER NOT NULL,
              type TEXT NOT NULL,
              trust TEXT NOT NULL,
              adapter_id TEXT NOT NULL,
              agent_id TEXT NOT NULL,
              session_id TEXT,
              project_id TEXT NOT NULL DEFAULT '',
              pet_id TEXT NOT NULL,
              local_date TEXT NOT NULL,
              occurred_at INTEGER NOT NULL,
              received_at INTEGER NOT NULL,
              state TEXT NOT NULL,
              active_delta_ms INTEGER NOT NULL DEFAULT 0,
              completion_kind TEXT,
              token_input INTEGER,
              token_output INTEGER,
              token_quality TEXT NOT NULL DEFAULT 'none',
              payload_json TEXT NOT NULL,
              UNIQUE(adapter_id, source_event_id)
            );
            CREATE INDEX IF NOT EXISTS idx_history_events_occurred ON events(occurred_at);
            CREATE TABLE IF NOT EXISTS sessions (
              session_pk TEXT PRIMARY KEY,
              adapter_id TEXT NOT NULL,
              agent_id TEXT NOT NULL,
              external_session_id TEXT NOT NULL,
              project_id TEXT NOT NULL DEFAULT '',
              pet_id TEXT NOT NULL,
              started_at INTEGER NOT NULL,
              ended_at INTEGER,
              terminal_state TEXT,
              active_ms INTEGER NOT NULL DEFAULT 0,
              token_input INTEGER NOT NULL DEFAULT 0,
              token_output INTEGER NOT NULL DEFAULT 0,
              token_quality TEXT NOT NULL DEFAULT 'none',
              last_state TEXT NOT NULL,
              last_seen_at INTEGER NOT NULL,
              UNIQUE(adapter_id, external_session_id)
            );
            CREATE TABLE IF NOT EXISTS daily_stats (
              local_date TEXT NOT NULL,
              pet_id TEXT NOT NULL,
              project_id TEXT NOT NULL DEFAULT '',
              adapter_id TEXT NOT NULL,
              sessions_completed INTEGER NOT NULL DEFAULT 0,
              sessions_failed INTEGER NOT NULL DEFAULT 0,
              active_ms INTEGER NOT NULL DEFAULT 0,
              token_input INTEGER NOT NULL DEFAULT 0,
              token_output INTEGER NOT NULL DEFAULT 0,
              token_quality TEXT NOT NULL DEFAULT 'none',
              PRIMARY KEY(local_date, pet_id, project_id, adapter_id)
            );
            CREATE TABLE IF NOT EXISTS quota_snapshots (
              snapshot_id TEXT PRIMARY KEY,
              updated_at TEXT NOT NULL,
              payload_json TEXT NOT NULL
            );
          `)
      },
    },
    {
      always: () => {
        // v3/v4 rebuild through the current writer, which uses the v6 cache columns, so they must exist before any later step.
        ensureCacheColumns(database)
      },
    },
    {
      version: 2,
      name: 'history-local-usage-cutoff',
      up: () => {
        database.exec(`
            CREATE TABLE IF NOT EXISTS history_metadata (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL
            );
          `)
        database.prepare(`
            INSERT INTO history_metadata(key, value) VALUES (?, ?)
            ON CONFLICT(key) DO NOTHING
          `).run(LOCAL_USAGE_CUTOFF_KEY, '0')
      },
    },
    {
      version: 3,
      name: 'history-global-local-usage',
      up: () => {
        database.exec(`
            UPDATE events SET pet_id = '${LOCAL_USAGE_PET_ID}' WHERE type = 'agent.token_usage';
            DELETE FROM daily_stats;
          `)
        rebuildEventDailyStats(database)
      },
    },
    {
      version: 4,
      name: 'history-unique-terminal-sessions',
      up: () => {
        database.exec(`
            CREATE INDEX IF NOT EXISTS idx_history_events_success_identity
              ON events(agent_id, session_id, project_id, pet_id) WHERE state = 'success';
            CREATE INDEX IF NOT EXISTS idx_history_events_success_time
              ON events(occurred_at, event_id) WHERE state = 'success';
          `)
        repairSuccessfulSessionOutcomes(database)
        database.exec(`
            UPDATE daily_stats SET sessions_completed = 0, sessions_failed = 0;
          `)
        rebuildSessionCompletions(database, localDate)
      },
    },
    {
      version: 5,
      name: 'history-daily-summary-covering-index',
      up: () => {
        database.exec(`
            CREATE INDEX IF NOT EXISTS idx_daily_stats_summary_cover
              ON daily_stats(
                pet_id, local_date, project_id, adapter_id,
                sessions_completed, sessions_failed, active_ms, token_input, token_output, token_quality
              );
          `)
      },
    },
    {
      version: 6,
      name: 'history-token-cache-split',
      up: () => {
        ensureCacheColumns(database)
        database.exec(`
            UPDATE events SET token_quality = 'estimated'
              WHERE type = 'agent.token_usage' AND token_quality = 'exact';
            DROP INDEX IF EXISTS idx_daily_stats_summary_cover;
            CREATE INDEX IF NOT EXISTS idx_history_events_success_time
              ON events(occurred_at, event_id) WHERE state = 'success';
            DELETE FROM daily_stats;
          `)
        rebuildEventDailyStats(database)
        rebuildSessionCompletions(database, localDate)
      },
    },
    {
      version: 7,
      name: 'history-partial-success-indexes',
      up: () => {
        database.exec(`
            DROP INDEX IF EXISTS idx_history_events_completion_identity;
            CREATE INDEX IF NOT EXISTS idx_history_events_success_identity
              ON events(agent_id, session_id, project_id, pet_id) WHERE state = 'success';
            CREATE INDEX IF NOT EXISTS idx_history_events_success_time
              ON events(occurred_at, event_id) WHERE state = 'success';
            DROP INDEX IF EXISTS idx_daily_stats_summary_cover;
            CREATE INDEX IF NOT EXISTS idx_daily_stats_pet_date ON daily_stats(pet_id, local_date);
            CREATE INDEX IF NOT EXISTS idx_history_sessions_last_seen ON sessions(last_seen_at);
          `)
      },
    },
    {
      always: () => {
        // ensureModelSchema is idempotent, so a database whose v8 marker was lost or half-applied still heals.
        const modelTableExisted = database.hasTable('daily_model_stats')
        ensureModelSchema(database)
        if (!database.hasMigration(8)) return
        // The v8 marker alone does not prove the aggregate is populated: a missing or empty table is rebuilt here.
        const lost = !modelTableExisted || (
          !database.prepare('SELECT 1 FROM daily_model_stats LIMIT 1').get()
          && database.prepare("SELECT 1 FROM events WHERE type = 'agent.token_usage' AND occurred_at >= 0 LIMIT 1").get()
        )
        if (lost) database.transaction(() => {
          database.exec('DELETE FROM daily_model_stats')
          rebuildModelStats(database)
        })
      },
    },
    {
      version: 8,
      name: 'history-token-model-breakdown',
      up: () => {
        database.exec('DELETE FROM daily_model_stats')
        rebuildModelStats(database)
      },
    },
    {
      always: () => {
        ensureSessionTimelineSchema(database, searchIndex)
      },
    },
    {
      version: 9,
      name: 'history-session-timeline',
      up: () => {
        // Pre-v9 sessions cannot get tool / permission counters or timelines back, so they keep timeline_tracked = 0.
        database.exec(`
            UPDATE sessions SET final_state = CASE
              WHEN last_state IN ('thinking', 'tool-running', 'waiting-permission', 'waiting-input') THEN 'open'
              WHEN last_state IN ('success', 'error') THEN last_state
              WHEN last_state = 'offline' THEN 'cancelled'
              WHEN terminal_state IN ('success', 'error') THEN terminal_state
              ELSE 'open' END;
            DELETE FROM session_model_usage;
          `)
        backfillSessionUsageKeys(database)
        rebuildSessionUsage(database)
      },
    },
  ]
}

function ensureSessionTimelineSchema(database: SqliteStore, searchIndex: SessionSearchIndex): void {
  database.addMissingColumns('sessions', {
    project_label: "TEXT NOT NULL DEFAULT ''",
    usage_key: "TEXT NOT NULL DEFAULT ''",
    final_state: "TEXT NOT NULL DEFAULT 'open'",
    last_tool: "TEXT NOT NULL DEFAULT ''",
    tool_runs: 'INTEGER NOT NULL DEFAULT 0',
    permission_waits: 'INTEGER NOT NULL DEFAULT 0',
    permission_wait_ms: 'INTEGER NOT NULL DEFAULT 0',
    state_since: 'INTEGER NOT NULL DEFAULT 0',
    timeline_tracked: 'INTEGER NOT NULL DEFAULT 0',
    timeline_count: 'INTEGER NOT NULL DEFAULT 0',
  })
  database.exec(`
      CREATE TABLE IF NOT EXISTS session_timeline (
        session_pk TEXT NOT NULL,
        seq INTEGER NOT NULL,
        occurred_at INTEGER NOT NULL,
        state TEXT NOT NULL,
        tool_name TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(session_pk, seq)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS session_model_usage (
        usage_key TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        last_at INTEGER NOT NULL DEFAULT 0,
        token_input INTEGER NOT NULL DEFAULT 0,
        token_output INTEGER NOT NULL DEFAULT 0,
        token_cache_read INTEGER NOT NULL DEFAULT 0,
        token_cache_write INTEGER NOT NULL DEFAULT 0,
        UNIQUE(usage_key, model)
      );
      CREATE INDEX IF NOT EXISTS idx_session_model_usage_last_at ON session_model_usage(last_at);
      CREATE INDEX IF NOT EXISTS idx_history_sessions_pet_seen
        ON sessions(pet_id, last_seen_at, session_pk);
      CREATE INDEX IF NOT EXISTS idx_history_sessions_pet_project_seen
        ON sessions(pet_id, project_id, last_seen_at, session_pk);
      DROP INDEX IF EXISTS idx_history_sessions_pet_final_seen;
      DROP INDEX IF EXISTS idx_history_sessions_last_seen;
    `)
  searchIndex.ensure()
}

function backfillSessionUsageKeys(database: SqliteStore): void {
  const update = database.prepare("UPDATE sessions SET usage_key = ? WHERE session_pk = ? AND usage_key = ''")
  const rows = database.prepare(`
      SELECT DISTINCT adapter_id, agent_id, session_id, project_id FROM events
      WHERE type != 'agent.token_usage' AND session_id IS NOT NULL AND session_id != ''
    `).all()
  for (const row of rows) {
    const adapterId = safeText(row.adapter_id)
    const externalId = typeof row.session_id === 'string' ? row.session_id : ''
    const source = localUsageKeySource(adapterId, externalId)
    if (!source) continue
    update.run(digest(source), historySessionPk(adapterId, safeText(row.agent_id), externalId, safeText(row.project_id)))
  }
}

function ensureModelSchema(database: SqliteStore): void {
  database.addMissingColumns('events', { token_model: "TEXT NOT NULL DEFAULT ''" })
  database.exec(`
      CREATE TABLE IF NOT EXISTS daily_model_stats (
        local_date TEXT NOT NULL,
        project_id TEXT NOT NULL DEFAULT '',
        adapter_id TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        token_input INTEGER NOT NULL DEFAULT 0,
        token_output INTEGER NOT NULL DEFAULT 0,
        token_cache_read INTEGER NOT NULL DEFAULT 0,
        token_cache_write INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(local_date, project_id, adapter_id, model)
      );
      CREATE INDEX IF NOT EXISTS idx_history_events_token_time
        ON events(occurred_at) WHERE type = 'agent.token_usage';
    `)
}

function ensureCacheColumns(database: SqliteStore): void {
  for (const table of ['events', 'daily_stats']) {
    database.addMissingColumns(table, {
      token_cache_read: 'INTEGER NOT NULL DEFAULT 0',
      token_cache_write: 'INTEGER NOT NULL DEFAULT 0',
    })
  }
}

function repairSuccessfulSessionOutcomes(database: SqliteStore): void {
  // 用事件原本的專案鍵找列：只有專案名稱的事件沒有 projectId，拿空字串找會改到未綁專案的同名 session。
  const facts: Array<{ fact: AchievementCompletedSessionFact; projectKey: string }> = []
  forEachCompletedSession(database, 0, (fact, projectKey) => { facts.push({ fact, projectKey }) })
  for (const { fact, projectKey } of facts) {
    database.prepare(`
        UPDATE sessions
        SET ended_at = ?, terminal_state = 'success', pet_id = ?
        WHERE session_pk = ?
      `).run(
      fact.completedAt,
      fact.petId,
      historySessionPk(fact.adapterId, fact.source, fact.sessionId, projectKey),
    )
  }
}
