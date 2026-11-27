/**
 * Independent low-frequency scheduler.
 *
 * Event hooks (session end, idle) give immediacy; this scheduler is the
 * backstop that catches whatever the hooks missed. Its queue is durable, its
 * tasks are idempotent by dedupe key, and every trigger is audited.
 */
import { newId } from './ids.js';
import { audit } from './proposal.js';
import { hotSignals } from './signals.js';

const KV_LAST_RUN = 'scheduler.last_run';
const KV_PAUSED = 'scheduler.paused';
const KV_LAST_REASON = 'scheduler.last_reason';

const hourOf = (now) => new Date(now).getHours();
const clampHour = (value) => ((Math.trunc(Number(value) || 0) % 24) + 24) % 24;

/** True when `now` falls inside the low-peak window (wrap-around supported). */
export function isHeavyWindow(now, cfg) {
  const [startRaw, endRaw] = cfg.scheduler.night_window ?? [2, 6];
  const start = clampHour(startRaw);
  const end = clampHour(endRaw);
  const hour = hourOf(now);
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

/** Next window start at or after `now` (ms). */
export function nextHeavyWindowStart(now, cfg) {
  const [startRaw] = cfg.scheduler.night_window ?? [2, 6];
  const start = clampHour(startRaw);
  const date = new Date(now);
  const candidate = new Date(date);
  candidate.setHours(start, 0, 0, 0);
  if (candidate.getTime() <= now) candidate.setDate(candidate.getDate() + 1);
  return candidate.getTime();
}

function kvGet(db, key) {
  return db.get('SELECT v FROM kv WHERE k = ?', key)?.v ?? null;
}

function kvSet(db, key, value, now = Date.now()) {
  db.run(
    'INSERT INTO kv(k, v, updated_at) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at',
    key,
    String(value),
    now,
  );
}

export function isPaused(db) {
  return kvGet(db, KV_PAUSED) === '1';
}

export function setPaused(db, paused, now = Date.now()) {
  kvSet(db, KV_PAUSED, paused ? '1' : '0', now);
  audit(db, { at: now, actor: 'user', action: paused ? 'scheduler.paused' : 'scheduler.resumed', decision: 'applied' });
  return isPaused(db);
}

/**
 * Insert a task once. The unique dedupe key makes re-scanning safe: the same
 * session/turn pair never produces two tasks.
 */
export function enqueue(db, task, now = Date.now()) {
  const id = newId('tsk', now);
  const result = db.run(
    `INSERT INTO scheduler_task(id, kind, target, project_id, payload_json, status, priority, heavy,
                               max_attempts, dedupe_key, not_before, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(dedupe_key) DO NOTHING`,
    id,
    task.kind,
    task.target ?? null,
    task.projectId ?? null,
    JSON.stringify(task.payload ?? {}),
    'pending',
    Number(task.priority ?? 100),
    task.heavy ? 1 : 0,
    Number(task.maxAttempts ?? 3),
    task.dedupeKey,
    task.notBefore ?? now,
    now,
    now,
  );
  return { created: Number(result.changes) > 0, id };
}

/**
 * Discover work that no event will announce: unreviewed sessions, repeated
 * demands, memory maintenance and skill audits.
 */
export function scanBacklog(db, cfg, { now = Date.now(), allowHeavy = true } = {}) {
  const created = [];
  const heavyNotBefore = allowHeavy ? now : nextHeavyWindowStart(now, cfg);

  const sessions = db.all(
    `SELECT * FROM reflect_log
      WHERE turns > reflected_turns
      ORDER BY last_at DESC
      LIMIT 50`,
  );
  for (const session of sessions) {
    const key = `reflect:${session.session_id}:${session.turns}`;
    const result = enqueue(
      db,
      {
        kind: 'reflect_session',
        target: session.session_id,
        projectId: session.project_id,
        payload: { turns: session.turns, reflectedTurns: session.reflected_turns },
        priority: 10,
        dedupeKey: key,
      },
      now,
    );
    if (result.created) created.push({ kind: 'reflect_session', id: result.id, target: session.session_id });
  }

  const signals = hotSignals(db, { kind: 'demand', minCount: cfg.skills.autoCreate.minRepeat, limit: 20 });
  for (const signal of signals) {
    const key = `skill:${signal.project_id ?? 'global'}:${signal.norm_key}`;
    const result = enqueue(
      db,
      {
        kind: 'skill_candidate',
        target: signal.norm_key,
        projectId: signal.project_id,
        payload: { signalId: signal.id, sample: signal.sample, count: signal.count },
        priority: 30,
        heavy: 1,
        dedupeKey: key,
        notBefore: heavyNotBefore,
      },
      now,
    );
    if (result.created) created.push({ kind: 'skill_candidate', id: result.id, target: signal.norm_key });
  }

  const projects = db.all('SELECT id FROM project ORDER BY last_seen_at DESC LIMIT 20');
  const day = new Date(now).toISOString().slice(0, 10);
  for (const project of projects) {
    const result = enqueue(
      db,
      {
        kind: 'memory_maintenance',
        target: project.id,
        projectId: project.id,
        payload: { day },
        priority: 60,
        heavy: 1,
        dedupeKey: `memory:${project.id}:${day}`,
        notBefore: heavyNotBefore,
      },
      now,
    );
    if (result.created) created.push({ kind: 'memory_maintenance', id: result.id, target: project.id });
  }

  if (cfg.scheduler.enabled && cfg.patrol.skillAudit) {
    const result = enqueue(
      db,
      {
        kind: 'skill_audit',
        target: day,
        payload: { day },
        priority: 70,
        heavy: 1,
        dedupeKey: `skill_audit:${day}`,
        notBefore: heavyNotBefore,
      },
      now,
    );
    if (result.created) created.push({ kind: 'skill_audit', id: result.id, target: day });
  }

  return created;
}

function parsePayload(text) {
  try {
    const parsed = JSON.parse(text ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function claimTasks(db, { now = Date.now(), limit = 1, allowHeavy = true } = {}) {
  const rows = db.all(
    `SELECT * FROM scheduler_task
      WHERE status IN ('pending')
        AND (not_before IS NULL OR not_before <= ?)
      ORDER BY priority ASC, created_at ASC
      LIMIT 50`,
    now,
  );
  const claimed = [];
  for (const row of rows) {
    if (claimed.length >= limit) break;
    if (row.heavy && !allowHeavy) continue;
    const updated = db.run(
      `UPDATE scheduler_task
          SET status = 'running', attempts = attempts + 1, updated_at = ?
        WHERE id = ? AND status = 'pending'`,
      now,
      row.id,
    );
    if (Number(updated.changes) === 1) {
      claimed.push({
        ...row,
        payload: parsePayload(row.payload_json),
        attempts: Number(row.attempts) + 1,
        status: 'running',
      });
    }
  }
  return claimed;
}

function finishY(deps, id, status, { result = null, error = null, notBefore = null, now }) {
  const { db } = deps;
  db.run(
    'UPDATE scheduler_task SET status = ?, result_json = ?, last_error = ?, not_before = ?, updated_at = ? WHERE id = ?',
    status,
    result ? JSON.stringify(result) : null,
    error,
    notBefore,
    now,
    id,
  );
}

/**
 * One scheduler cycle. `handlers` maps task kind to an async function; the
 * cycle owns claim/complete/backoff and never lets a handler hold the queue.
 */
export async function runSchedulerCycle(deps, options = {}) {
  const { db, cfg } = deps;
  const now = options.now ?? Date.now();
  const forced = Boolean(options.forced);
  const isIdle = options.isIdle ?? true;
  const startedAt = now;
  const runId = newId('schrun', now);

  if (!cfg.scheduler.enabled) return { status: 'disabled', runId };
  if (isPaused(db)) return { status: 'paused', runId };

  const lastRun = Number(kvGet(db, KV_LAST_RUN) ?? 0);
  const intervalMs = cfg.scheduler.interval_minutes * 60_000;
  const pressure = Math.max(0, Math.min(1, Number(options.pressure) || 0));
  const effectiveInterval = intervalMs * (1 + pressure * 2);
  const graceMs = cfg.scheduler.misfire_grace_minutes * 60_000;
  const sinceLast = lastRun > 0 ? now - lastRun : Number.POSITIVE_INFINITY;
  if (!forced && sinceLast < effectiveInterval) {
    return { status: 'not-due', runId, nextInMs: Math.round(effectiveInterval - sinceLast) };
  }
  if (cfg.scheduler.idle_only && !isIdle && !forced) {
    return { status: 'waiting-idle', runId };
  }

  const misfired = lastRun > 0 && sinceLast > effectiveInterval + graceMs;
  const allowHeavy = forced || isHeavyWindow(now, cfg);

  db.run(
    'INSERT INTO scheduler_run(id, started_at, reason, scope, status) VALUES (?,?,?,?,?)',
    runId,
    startedAt,
    forced ? (options.reason ?? 'manual') : 'tick',
    isIdle ? 'idle' : 'busy',
    'running',
  );

  const enqueued = scanBacklog(db, cfg, { now, allowHeavy });
  const claimed = claimTasks(db, { now, limit: cfg.scheduler.max_concurrency, allowHeavy });

  let done = 0;
  let deferred = 0;
  let failed = 0;
  const details = [];

  for (const task of claimed) {
    const handler = options.handlers?.[task.kind];
    if (!handler) {
      finishY(deps, task.id, 'skipped', { error: 'no handler', now });
      details.push({ kind: task.kind, id: task.id, status: 'skipped' });
      continue;
    }
    let outcome;
    try {
      outcome = await handler(task, { now, isIdle });
    } catch (error) {
      outcome = { ok: false, degraded: 'failed', error };
    }
    if (outcome?.ok) {
      finishY(deps, task.id, 'done', { result: outcome.result ?? null, now });
      done += 1;
      details.push({ kind: task.kind, id: task.id, status: 'done' });
    } else if (outcome?.degraded === 'rate_limited' || outcome?.degraded === 'timeout') {
      const retryAfter = Math.max(60_000, Number(outcome.retryAfterMs) || 60_000);
      const attempts = Number(task.attempts);
      const exhausted = attempts >= Number(task.max_attempts);
      finishY(deps, task.id, exhausted ? 'failed' : 'pending', {
        error: outcome.degraded,
        notBefore: exhausted ? null : now + retryAfter,
        now,
      });
      deferred += exhausted ? 0 : 1;
      if (exhausted) failed += 1;
      details.push({ kind: task.kind, id: task.id, status: exhausted ? 'failed' : 'deferred', degraded: outcome.degraded });
    } else {
      const attempts = Number(task.attempts);
      const exhausted = attempts >= Number(task.max_attempts);
      const backoff = 60_000 * 2 ** Math.min(6, attempts - 1);
      finishY(deps, task.id, exhausted ? 'failed' : 'pending', {
        error: String(outcome?.error?.message ?? 'failed'),
        notBefore: exhausted ? null : now + backoff,
        now,
      });
      if (exhausted) failed += 1;
      else deferred += 1;
      details.push({ kind: task.kind, id: task.id, status: exhausted ? 'failed' : 'retry' });
    }
  }

  const degraded = details.find((item) => item.degraded)?.degraded ?? null;
  db.run(
    `UPDATE scheduler_run
        SET finished_at = ?, scanned = ?, enqueued = ?, claimed = ?, done = ?, deferred = ?,
            failed = ?, degraded = ?, status = ?, summary_json = ?
      WHERE id = ?`,
    Date.now(),
    enqueued.length,
    enqueued.length,
    claimed.length,
    done,
    deferred,
    failed,
    degraded,
    misfired ? 'misfired' : 'done',
    JSON.stringify({ details, misfired, allowHeavy, pressure }),
    runId,
  );

  kvSet(db, KV_LAST_RUN, now, now);
  kvSet(db, KV_LAST_REASON, forced ? (options.reason ?? 'manual') : misfired ? 'tick-misfired' : 'tick', now);

  audit(db, {
    at: now,
    actor: 'scheduler',
    action: 'scheduler.trigger',
    decision: forced ? 'manual' : 'automatic',
    note: misfired ? 'misfire-recovery' : null,
    meta: {
      runId,
      reason: forced ? (options.reason ?? 'manual') : 'tick',
      enqueued: enqueued.length,
      claimed: claimed.length,
      done,
      deferred,
      failed,
      allowHeavy,
      degraded,
      scope: { idle: isIdle, pressure },
    },
  });

  return {
    status: 'ran',
    runId,
    enqueued: enqueued.length,
    claimed: claimed.length,
    done,
    deferred,
    failed,
    degraded,
    misfired,
    allowHeavy,
    details,
  };
}

export function schedulerStatus(db, cfg, { now = Date.now() } = {}) {
  const counts = db.all('SELECT status, COUNT(*) AS n FROM scheduler_task GROUP BY status');
  const kinds = db.all('SELECT kind, status, COUNT(*) AS n FROM scheduler_task GROUP BY kind, status');
  const lastRun = Number(kvGet(db, KV_LAST_RUN) ?? 0);
  const nextRun = lastRun ? lastRun + cfg.scheduler.interval_minutes * 60_000 : now;
  return {
    enabled: cfg.scheduler.enabled,
    paused: isPaused(db),
    intervalMinutes: cfg.scheduler.interval_minutes,
    idleOnly: cfg.scheduler.idle_only,
    nightWindow: cfg.scheduler.night_window,
    inHeavyWindow: isHeavyWindow(now, cfg),
    lastRun: lastRun || null,
    nextRun: nextRun > now ? nextRun : now,
    reason: kvGet(db, KV_LAST_REASON),
    tasksByStatus: Object.fromEntries(counts.map((row) => [row.status, Number(row.n)])),
    tasksByKind: kinds.map((row) => ({ kind: row.kind, status: row.status, n: Number(row.n) })),
    lastRuns: db.all('SELECT * FROM scheduler_run ORDER BY started_at DESC LIMIT 5'),
  };
}

export function pendingTaskCount(db) {
  const row = db.get("SELECT COUNT(*) AS n FROM scheduler_task WHERE status IN ('pending','running')");
  return Number(row?.n ?? 0);
}
