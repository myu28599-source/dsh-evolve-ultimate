/**
 * Storage layer: one SQLite file per profile, WAL mode.
 *
 * `node:sqlite` is a synchronous API; every write goes through `tx()` so a
 * statement batch commits atomically and cannot interleave with another
 * writer. The schema is created idempotently and versioned in `schema_meta`.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const SCHEMA_VERSION = 3;

export const DDL = `
CREATE TABLE IF NOT EXISTS schema_meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS project(
  id             TEXT PRIMARY KEY,
  root           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  first_seen_at  INTEGER NOT NULL,
  last_seen_at   INTEGER NOT NULL,
  settings_json  TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS memory(
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL,
  title          TEXT NOT NULL,
  body           TEXT NOT NULL,
  tags           TEXT NOT NULL DEFAULT '',
  norm_key       TEXT NOT NULL,
  tier           TEXT NOT NULL DEFAULT 'normal',
  status         TEXT NOT NULL DEFAULT 'active',
  source         TEXT NOT NULL,
  source_session TEXT,
  source_seq     INTEGER,
  evidence       TEXT,
  confidence     REAL NOT NULL DEFAULT 0.6,
  reversible     INTEGER NOT NULL DEFAULT 1,
  pinned         INTEGER NOT NULL DEFAULT 0,
  hits           INTEGER NOT NULL DEFAULT 0,
  last_hit_at    INTEGER,
  heat           REAL NOT NULL DEFAULT 0,
  version        INTEGER NOT NULL DEFAULT 1,
  merge_of       TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  deleted_at     INTEGER,
  deleted_reason TEXT,
  meta_json      TEXT NOT NULL DEFAULT '{}',
  CHECK (status IN ('active','stale','archived','tombstone')),
  CHECK (tier   IN ('core','normal','ephemeral')),
  CHECK (length(body) <= 8000),
  CHECK (length(title) <= 200)
);
CREATE INDEX IF NOT EXISTS ix_memory_proj_status ON memory(project_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS ix_memory_heat        ON memory(project_id, heat DESC);
CREATE INDEX IF NOT EXISTS ix_memory_hit         ON memory(project_id, last_hit_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS ux_memory_norm ON memory(project_id, norm_key) WHERE status <> 'tombstone';

CREATE TABLE IF NOT EXISTS memory_rev(
  memory_id  TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  version    INTEGER NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  tags       TEXT NOT NULL DEFAULT '',
  change     TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  hash       TEXT NOT NULL,
  PRIMARY KEY(memory_id, version)
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  memory_id UNINDEXED,
  tok_title,
  tok_body,
  tok_tags,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS memory_bigram(
  memory_id TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  gram      TEXT NOT NULL,
  PRIMARY KEY(memory_id, gram)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ix_bigram_gram ON memory_bigram(gram);

CREATE TABLE IF NOT EXISTS memory_link(
  from_id    TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  to_id      TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  rel        TEXT NOT NULL,
  weight     REAL NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY(from_id, to_id, rel)
);

CREATE TABLE IF NOT EXISTS skill(
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL UNIQUE,
  project_id      TEXT REFERENCES project(id) ON DELETE CASCADE,
  description     TEXT NOT NULL,
  when_to_use     TEXT,
  status          TEXT NOT NULL DEFAULT 'active',
  pinned          INTEGER NOT NULL DEFAULT 0,
  current_version INTEGER NOT NULL DEFAULT 1,
  invocation_json TEXT NOT NULL DEFAULT '{"modelInvocable":true,"userInvocable":true}',
  calls           INTEGER NOT NULL DEFAULT 0,
  successes       INTEGER NOT NULL DEFAULT 0,
  failures        INTEGER NOT NULL DEFAULT 0,
  last_used_at    INTEGER,
  source          TEXT NOT NULL,
  confidence      REAL NOT NULL DEFAULT 0.6,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  deleted_at      INTEGER,
  meta_json       TEXT NOT NULL DEFAULT '{}',
  CHECK (status IN ('active','stale','archived','tombstone'))
);

CREATE TABLE IF NOT EXISTS skill_version(
  skill_id     TEXT NOT NULL REFERENCES skill(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL,
  content      TEXT NOT NULL,
  frontmatter_json TEXT NOT NULL DEFAULT '{}',
  hash         TEXT NOT NULL,
  change_reason TEXT,
  proposal_id  TEXT,
  rollback_of  INTEGER,
  created_at   INTEGER NOT NULL,
  created_by   TEXT NOT NULL,
  PRIMARY KEY(skill_id, version),
  CHECK (length(content) <= 20000)
);

CREATE TABLE IF NOT EXISTS skill_call(
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  skill_id   TEXT NOT NULL REFERENCES skill(id) ON DELETE CASCADE,
  at         INTEGER NOT NULL,
  session_id TEXT,
  outcome    TEXT NOT NULL,
  note       TEXT
);

CREATE TABLE IF NOT EXISTS proposal(
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  risk          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
  project_id    TEXT,
  target_kind   TEXT,
  target_id     TEXT,
  payload_json  TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  confidence    REAL NOT NULL DEFAULT 0.5,
  origin        TEXT NOT NULL,
  origin_session TEXT,
  origin_seq    INTEGER,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER,
  decided_by    TEXT,
  decided_at    INTEGER,
  decision_note TEXT,
  applied_at    INTEGER,
  rollback_of   TEXT,
  CHECK (risk IN ('low','medium','high')),
  CHECK (status IN ('pending','approved','rejected','applied','expired','rolled_back'))
);
CREATE INDEX IF NOT EXISTS ix_proposal_queue ON proposal(status, risk, created_at);

CREATE TABLE IF NOT EXISTS approval(
  id            TEXT PRIMARY KEY,
  proposal_id   TEXT REFERENCES proposal(id) ON DELETE SET NULL,
  session_id    TEXT,
  tool_name     TEXT,
  asked_at      INTEGER NOT NULL,
  outcome       TEXT NOT NULL,
  reason        TEXT,
  display_reason TEXT,
  latency_ms    INTEGER
);

CREATE TABLE IF NOT EXISTS audit(
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  target_kind TEXT,
  target_id   TEXT,
  project_id  TEXT,
  session_id  TEXT,
  seq         INTEGER,
  before_hash TEXT,
  after_hash  TEXT,
  decision    TEXT,
  note        TEXT,
  meta_json   TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS ix_audit_at ON audit(at DESC);
CREATE INDEX IF NOT EXISTS ix_audit_target ON audit(target_kind, target_id, at DESC);

CREATE TABLE IF NOT EXISTS token_ledger(
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  at             INTEGER NOT NULL,
  session_id     TEXT,
  turn           INTEGER,
  step           INTEGER,
  channel        TEXT NOT NULL,
  provider       TEXT,
  model          TEXT,
  input_tokens   INTEGER,
  output_tokens  INTEGER,
  cache_read     INTEGER,
  cache_write    INTEGER,
  original_chars INTEGER,
  actual_chars   INTEGER,
  saved_chars    INTEGER,
  tool_name      TEXT,
  call_id        TEXT,
  purpose        TEXT,
  meta_json      TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS ix_ledger_at ON token_ledger(at DESC);
CREATE INDEX IF NOT EXISTS ix_ledger_session ON token_ledger(session_id, at DESC);

CREATE TABLE IF NOT EXISTS sync_state(
  scope        TEXT PRIMARY KEY,
  backend      TEXT NOT NULL,
  last_pull_at INTEGER,
  last_push_at INTEGER,
  local_rev    INTEGER NOT NULL DEFAULT 0,
  remote_rev   TEXT,
  snapshot_dir TEXT,
  last_error   TEXT
);

CREATE TABLE IF NOT EXISTS sync_conflict(
  id           TEXT PRIMARY KEY,
  scope        TEXT NOT NULL,
  kind         TEXT NOT NULL,
  entity_id    TEXT NOT NULL,
  local_hash   TEXT NOT NULL,
  remote_hash  TEXT NOT NULL,
  local_json   TEXT NOT NULL,
  remote_json  TEXT NOT NULL,
  local_rev    INTEGER,
  remote_rev   TEXT,
  status       TEXT NOT NULL DEFAULT 'open',
  detected_at  INTEGER NOT NULL,
  resolved_at  INTEGER,
  resolution   TEXT,
  snapshot_ref TEXT,
  CHECK (status IN ('open','resolved-local','resolved-remote','resolved-merged','ignored'))
);

CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS demand_signal(
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  project_id TEXT,
  session_id TEXT,
  kind       TEXT NOT NULL,
  norm_key   TEXT NOT NULL,
  sample     TEXT,
  count      INTEGER NOT NULL DEFAULT 1,
  consumed_by TEXT
);
CREATE INDEX IF NOT EXISTS ix_signal ON demand_signal(project_id, kind, norm_key, at DESC);

CREATE TABLE IF NOT EXISTS patrol_run(
  id           TEXT PRIMARY KEY,
  started_at   INTEGER NOT NULL,
  finished_at  INTEGER,
  scope        TEXT,
  actions      INTEGER NOT NULL DEFAULT 0,
  proposals    INTEGER NOT NULL DEFAULT 0,
  tokens_used  INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'running',
  summary_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS reflect_log(
  session_id        TEXT PRIMARY KEY,
  project_id        TEXT,
  turns             INTEGER NOT NULL DEFAULT 0,
  reflected_turns   INTEGER NOT NULL DEFAULT 0,
  first_at          INTEGER NOT NULL,
  last_at           INTEGER NOT NULL,
  last_reflected_at INTEGER,
  note              TEXT
);

CREATE TABLE IF NOT EXISTS scheduler_task(
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  target       TEXT,
  project_id   TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status       TEXT NOT NULL DEFAULT 'pending',
  priority     INTEGER NOT NULL DEFAULT 100,
  heavy        INTEGER NOT NULL DEFAULT 0,
  attempts     INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  dedupe_key   TEXT NOT NULL UNIQUE,
  not_before   INTEGER,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  last_error   TEXT,
  result_json  TEXT,
  CHECK (status IN ('pending','running','done','failed','deferred','skipped'))
);
CREATE INDEX IF NOT EXISTS ix_task_queue ON scheduler_task(status, not_before, priority);
CREATE INDEX IF NOT EXISTS ix_task_kind  ON scheduler_task(kind, status);

CREATE TABLE IF NOT EXISTS scheduler_run(
  id           TEXT PRIMARY KEY,
  started_at   INTEGER NOT NULL,
  finished_at  INTEGER,
  reason       TEXT NOT NULL,
  scope        TEXT,
  scanned      INTEGER NOT NULL DEFAULT 0,
  enqueued     INTEGER NOT NULL DEFAULT 0,
  claimed      INTEGER NOT NULL DEFAULT 0,
  done         INTEGER NOT NULL DEFAULT 0,
  deferred     INTEGER NOT NULL DEFAULT 0,
  failed       INTEGER NOT NULL DEFAULT 0,
  degraded     TEXT,
  status       TEXT NOT NULL DEFAULT 'running',
  summary_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS turn_trace(
  id               TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL,
  project_id       TEXT,
  turn             INTEGER NOT NULL,
  prompt_preview   TEXT,
  response_preview TEXT,
  tool_seq_json    TEXT NOT NULL DEFAULT '[]',
  tool_sig         TEXT,
  tools_total      INTEGER NOT NULL DEFAULT 0,
  tools_failed     INTEGER NOT NULL DEFAULT 0,
  recovery_json    TEXT NOT NULL DEFAULT '[]',
  turn_reason      TEXT NOT NULL DEFAULT 'completed',
  llm_ms           INTEGER NOT NULL DEFAULT 0,
  tool_ms          INTEGER NOT NULL DEFAULT 0,
  steps            INTEGER NOT NULL DEFAULT 0,
  feedback_rating  TEXT,
  feedback_note    TEXT,
  distilled_at     INTEGER,
  created_at       INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ix_turn_trace_session_turn ON turn_trace(session_id, turn);
CREATE INDEX IF NOT EXISTS ix_turn_trace_project_sig ON turn_trace(project_id, tool_sig, created_at);
CREATE INDEX IF NOT EXISTS ix_turn_trace_distilled ON turn_trace(project_id, distilled_at, turn_reason);
`;

/**
 * Open (or create) the database. Returns a handle with prepared-statement
 * caching, a transaction helper, and idempotent migration.
 */
export function openDatabase(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 4000');
  migrate(db);
  return wrap(db);
}

export function migrate(db) {
  db.exec(DDL);
  const row = db.prepare('SELECT v FROM schema_meta WHERE k = ?').get('schema_version');
  if (!row) {
    db.prepare('INSERT INTO schema_meta(k, v) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
  } else if (Number(row.v) > SCHEMA_VERSION) {
    throw new Error(`evolve: database schema ${row.v} is newer than this plugin (${SCHEMA_VERSION})`);
  } else if (Number(row.v) < SCHEMA_VERSION) {
    db.prepare('UPDATE schema_meta SET v = ? WHERE k = ?').run(String(SCHEMA_VERSION), 'schema_version');
  }
}

function wrap(raw) {
  const cache = new Map();
  const stmt = (sql) => {
    let prepared = cache.get(sql);
    if (!prepared) {
      prepared = raw.prepare(sql);
      cache.set(sql, prepared);
    }
    return prepared;
  };

  let depth = 0;
  const handle = {
    raw,
    sql: (text) => stmt(text),
    exec: (text) => raw.exec(text),
    get: (text, ...params) => stmt(text).get(...params),
    all: (text, ...params) => stmt(text).all(...params),
    run: (text, ...params) => stmt(text).run(...params),
    /** Run `fn` inside BEGIN IMMEDIATE … COMMIT; nested calls reuse the outer transaction. */
    tx(fn) {
      if (depth > 0) {
        depth += 1;
        try {
          return fn(handle);
        } finally {
          depth -= 1;
        }
      }
      raw.exec('BEGIN IMMEDIATE');
      depth = 1;
      try {
        const result = fn(handle);
        raw.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          raw.exec('ROLLBACK');
        } catch {
          /* rollback failures are secondary to the original error */
        }
        throw error;
      } finally {
        depth = 0;
      }
    },
    checkpoint(mode = 'PASSIVE') {
      try {
        raw.exec(`PRAGMA wal_checkpoint(${mode})`);
      } catch {
        /* checkpoint is best effort */
      }
    },
    close() {
      cache.clear();
      handle.checkpoint('TRUNCATE');
      raw.close();
    },
  };
  return handle;
}

export const dbPathFor = (dataDir) => join(dataDir, 'evolve.db');
