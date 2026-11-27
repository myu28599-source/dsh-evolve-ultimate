/**
 * Repetition signals: the raw material for skill proposals and reflection.
 *
 * A signal is counted, not stored per event, so a chatty session cannot grow
 * the table without bound.
 */
import { fingerprint } from './text.js';

export function bumpSignal(db, cfg, { projectId, sessionId, kind, key, sample = null, at = Date.now(), windowMs = 7 * 86_400_000 }) {
  const normKey = key ?? fingerprint(sample ?? '');
  if (!normKey) return null;
  const recent = db.get(
    `SELECT * FROM demand_signal
      WHERE project_id IS ? AND kind = ? AND norm_key = ? AND at >= ?
      ORDER BY at DESC LIMIT 1`,
    projectId ?? null,
    kind,
    normKey,
    at - windowMs,
  );
  if (recent) {
    db.run('UPDATE demand_signal SET count = count + 1, at = ? WHERE id = ?', at, recent.id);
    return { ...recent, count: Number(recent.count) + 1, at };
  }
  db.run(
    'INSERT INTO demand_signal(at, project_id, session_id, kind, norm_key, sample, count) VALUES (?,?,?,?,?,?,1)',
    at,
    projectId ?? null,
    sessionId ?? null,
    kind,
    normKey,
    sample ? String(sample).slice(0, 240) : null,
  );
  return { id: null, projectId, kind, normKey, count: 1, at };
}

/** Signals that crossed a threshold and have not produced a proposal yet. */
export function hotSignals(db, { projectId = null, kind = null, minCount = 2, limit = 20 } = {}) {
  const clauses = ['consumed_by IS NULL', 'count >= ?'];
  const args = [minCount];
  if (projectId) {
    clauses.push('project_id = ?');
    args.push(projectId);
  }
  if (kind) {
    clauses.push('kind = ?');
    args.push(kind);
  }
  args.push(limit);
  return db.all(`SELECT * FROM demand_signal WHERE ${clauses.join(' AND ')} ORDER BY count DESC, at DESC LIMIT ?`, ...args);
}

export function consumeSignal(db, id, proposalId) {
  db.run('UPDATE demand_signal SET consumed_by = ? WHERE id = ?', proposalId, id);
}

export function signalStats(db) {
  const rows = db.all('SELECT kind, COUNT(*) AS n, COALESCE(SUM(count),0) AS total FROM demand_signal GROUP BY kind');
  return Object.fromEntries(rows.map((row) => [row.kind, { rows: Number(row.n), events: Number(row.total) }]));
}
