/**
 * Memory layer: project scoping, dedupe, revisions, lifecycle, soft delete.
 *
 * Every write is reversible: the row keeps its revisions, deletions are
 * status transitions, and only an explicit `purge` removes bytes.
 */
import { newId } from './ids.js';
import { fingerprint, sha1 } from './text.js';
import { buildVolatility, classifyVolatility, readVolatility, tierDays } from './volatility.js';

const DAY_MS = 86_400_000;

const SECRET_PATTERNS = [
  /(?:^|[^A-Za-z0-9])sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /-----BEGIN\s+[A-Z ]+PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+\/=-]{16,}/i,
  /\b(?:api[_-]?key|secret|token|password|passwd|pwd|authorization)\s*[:=]\s*["']?[^\s"']{8,}/i,
];
export const containsSecret = (value) => {
  if (value == null) return false;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return SECRET_PATTERNS.some((re) => re.test(String(text ?? '')));
};
const assertNoSecretWrite = (fields) => {
  for (const [field, value] of Object.entries(fields)) {
    if (containsSecret(value)) throw new Error(`evolve: secret detected in memory ${field}; write rejected`);
  }
};

function parseMetaJson(text) {
  try {
    const parsed = JSON.parse(text ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Decide the volatility block for a fresh write. An explicit
 * input.meta.volatility (object, or null = "human judged this stable")
 * always wins and is recorded as manual; otherwise the deterministic
 * classifier runs unless volatility is disabled in config.
 */
function resolveWriteVolatility(cfg, input, fields, now) {
  const meta = input.meta && typeof input.meta === 'object' ? { ...input.meta } : {};
  if (input.meta && typeof input.meta === 'object' && 'volatility' in input.meta) {
    const explicit = input.meta.volatility;
    if (explicit === null) {
      meta.volatility = buildVolatility({ tier: null, reasons: ['manual'], now, cfg, manual: true });
    } else if (explicit && typeof explicit === 'object') {
      const tier = explicit.tier === 'short' || explicit.tier === 'medium' ? explicit.tier : null;
      meta.volatility = {
        tier,
        reasons: Array.isArray(explicit.reasons) ? explicit.reasons : ['manual'],
        classifiedAt: explicit.classifiedAt ?? now,
        reviewAfter: tier ? explicit.reviewAfter ?? now + tierDays(cfg, tier) * DAY_MS : null,
        lastVerifiedAt: explicit.lastVerifiedAt ?? null,
        manual: true,
      };
    } else {
      delete meta.volatility;
    }
    return meta;
  }
  if (cfg?.volatility?.enabled === false) return meta;
  const { tier, reasons } = classifyVolatility(fields);
  if (tier) meta.volatility = buildVolatility({ tier, reasons, now, cfg });
  else delete meta.volatility;
  return meta;
}

export const MEMORY_KINDS = new Set([
  'fact',
  'preference',
  'decision',
  'pitfall',
  'procedure',
  'glossary',
  'env',
]);

/** Resolve (or create) the project scope for a working directory. */
const normalizeRoot = (root) =>
  String(root ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

export function ensureProject(db, root, { name, now = Date.now() } = {}) {
  const normalized = String(root ?? '').trim();
  if (!normalized) throw new Error('evolve: project root is required');
  const id = `prj_${sha1(normalized).slice(0, 16)}`;
  // Same directory spelled differently (case / slashes / trailing slash)
  // must not split into two projects; reuse the existing row if found.
  const key = normalizeRoot(normalized);
  const existing =
    db.get('SELECT * FROM project WHERE id = ?', id) ??
    db.all('SELECT * FROM project').find((row) => normalizeRoot(row.root) === key);
  if (existing) {
    db.run('UPDATE project SET last_seen_at = ? WHERE id = ?', now, existing.id);
    return { ...existing, last_seen_at: now };
  }
  const label = name || basename(normalized);
  db.run(
    'INSERT INTO project(id, root, name, first_seen_at, last_seen_at) VALUES (?,?,?,?,?)',
    id,
    normalized,
    label,
    now,
    now,
  );
  return db.get('SELECT * FROM project WHERE id = ?', id);
}

function basename(p) {
  const parts = String(p).split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || 'project';
}

function indexMemory(db, tokenizer, row) {
  db.run('DELETE FROM memory_fts WHERE memory_id = ?', row.id);
  db.run('DELETE FROM memory_bigram WHERE memory_id = ?', row.id);
  db.run(
    'INSERT INTO memory_fts(memory_id, tok_title, tok_body, tok_tags) VALUES (?,?,?,?)',
    row.id,
    tokenizer.indexText(row.title),
    tokenizer.indexText(row.body),
    tokenizer.indexText(row.tags ?? ''),
  );
  const grams = new Set([
    ...tokenizer.grams(row.title),
    ...tokenizer.grams(row.tags ?? ''),
    ...tokenizer.grams(row.body).slice(0, 400),
  ]);
  for (const gram of grams) {
    db.run('INSERT OR IGNORE INTO memory_bigram(memory_id, gram) VALUES (?,?)', row.id, gram);
  }
}

function unindexMemory(db, id) {
  db.run('DELETE FROM memory_fts WHERE memory_id = ?', id);
  db.run('DELETE FROM memory_bigram WHERE memory_id = ?', id);
}

/** Jaccard similarity over token sets: used for near-duplicate detection. */
export function similarity(tokenizer, a, b) {
  const left = new Set(tokenizer.tokenize(a));
  const right = new Set(tokenizer.tokenize(b));
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/**
 * Write a memory. Exact duplicates bump the existing row instead of growing
 * the table; near duplicates are reported so a merge proposal can be raised.
 */
export function remember(db, tokenizer, cfg, input) {
  const now = input.now ?? Date.now();
  const projectId = input.projectId;
  if (!projectId) throw new Error('evolve: projectId is required');
  const kind = MEMORY_KINDS.has(input.kind) ? input.kind : 'fact';
  const title = String(input.title ?? '').trim();
  if (!title) throw new Error('evolve: memory title is required');
  const limit = cfg.memory.maxBodyChars;
  const rawBody = String(input.body ?? '').trim();
  const body = rawBody.length > limit ? `${rawBody.slice(0, limit - 1)}…` : rawBody;
  const tags = String(input.tags ?? '').trim();
  const source = String(input.source ?? 'model:tool:evolve_remember');
  assertNoSecretWrite({ title, body, tags, evidence: input.evidence ?? null, source });
  const normKey = fingerprint(title, body);

  const exact = db.get(
    `SELECT * FROM memory WHERE project_id = ? AND norm_key = ? AND status <> 'tombstone'`,
    projectId,
    normKey,
  );
  if (exact) {
    db.run(
      'UPDATE memory SET confidence = MAX(confidence, ?), heat = MIN(1.0, heat + 0.1), updated_at = ? WHERE id = ?',
      Number(input.confidence ?? 0.6),
      now,
      exact.id,
    );
    return { action: 'duplicate', memory: db.get('SELECT * FROM memory WHERE id = ?', exact.id) };
  }

  const candidateRows = db.all(
    `SELECT m.*, COUNT(*) AS overlap
       FROM memory_bigram b
       JOIN memory m ON m.id = b.memory_id
      WHERE b.gram IN (SELECT value FROM json_each(?))
        AND m.project_id = ?
        AND m.status IN ('active','stale')
      GROUP BY m.id
      ORDER BY overlap DESC
      LIMIT 8`,
    JSON.stringify(tokenizer.grams(title).slice(0, 64)),
    projectId,
  );
  for (const row of candidateRows) {
    const score = similarity(tokenizer, title, row.title);
    if (score >= cfg.memory.mergeSimilarity) {
      return { action: 'near-duplicate', memory: row, similarity: score };
    }
  }

  const meta = resolveWriteVolatility(cfg, input, { kind, title, body, tags }, now);
  const id = newId('mem', now);
  const confidence = clamp01(input.confidence ?? 0.6);
  db.tx((h) => {
    h.run(
      `INSERT INTO memory(id, project_id, kind, title, body, tags, norm_key, tier, status, source,
                          source_session, source_seq, evidence, confidence, reversible, pinned,
                          created_at, updated_at, meta_json)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      projectId,
      kind,
      title,
      body,
      tags,
      normKey,
      input.tier === 'core' || input.tier === 'ephemeral' ? input.tier : 'normal',
      'active',
      source,
      input.sessionId ?? null,
      input.seq ?? null,
      input.evidence ?? null,
      confidence,
      input.reversible === 0 ? 0 : 1,
      input.pinned ? 1 : 0,
      now,
      now,
      JSON.stringify(meta),
    );
    h.run(
      `INSERT INTO memory_rev(memory_id, version, title, body, tags, change, created_at, created_by, hash)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      id,
      1,
      title,
      body,
      tags,
      'create',
      now,
      source,
      sha1(`${title}\u0001${body}`),
    );
    indexMemory(h, tokenizer, { id, title, body, tags });
  });
  return { action: 'created', memory: db.get('SELECT * FROM memory WHERE id = ?', id) };
}

/** Update title/body/tags; the previous revision stays readable and rollback-able. */
export function updateMemory(db, tokenizer, cfg, { id, projectId = null, title, body, tags, change = 'update', actor = 'model', now = Date.now() }) {
  const current = getMemory(db, id, { projectId });
  if (!current) throw new Error(`evolve: memory ${id} not found`);
  if (current.status === 'tombstone') throw new Error(`evolve: memory ${id} is deleted`);
  const nextTitle = title != null ? String(title).trim() : current.title;
  const rawBody = body != null ? String(body).trim() : current.body;
  const nextBody = rawBody.length > cfg.memory.maxBodyChars ? `${rawBody.slice(0, cfg.memory.maxBodyChars - 1)}…` : rawBody;
  const nextTags = tags != null ? String(tags).trim() : current.tags;
  assertNoSecretWrite({ title: nextTitle, body: nextBody, tags: nextTags });
  const version = Number(current.version) + 1;

  // Content changed → reclassify volatility and restart the review clock,
  // unless a human pinned the tag manually or the classifier is disabled.
  const nextMeta = parseMetaJson(current.meta_json);
  const prevVol = readVolatility(current);
  if (!prevVol?.manual && cfg?.volatility?.enabled !== false) {
    const { tier, reasons } = classifyVolatility({ kind: current.kind, title: nextTitle, body: nextBody, tags: nextTags });
    if (tier) nextMeta.volatility = buildVolatility({ tier, reasons, now, cfg });
    else delete nextMeta.volatility;
  }

  db.tx((h) => {
    h.run(
      'UPDATE memory SET title = ?, body = ?, tags = ?, version = ?, updated_at = ?, norm_key = ?, meta_json = ? WHERE id = ?',
      nextTitle,
      nextBody,
      nextTags,
      version,
      now,
      fingerprint(nextTitle, nextBody),
      JSON.stringify(nextMeta),
      id,
    );
    h.run(
      `INSERT INTO memory_rev(memory_id, version, title, body, tags, change, created_at, created_by, hash)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      id,
      version,
      nextTitle,
      nextBody,
      nextTags,
      change,
      now,
      actor,
      sha1(`${nextTitle}\u0001${nextBody}`),
    );
    indexMemory(h, tokenizer, { id, title: nextTitle, body: nextBody, tags: nextTags });
  });
  return db.get('SELECT * FROM memory WHERE id = ?', id);
}

/** Lifecycle transition with an explicit, auditable reason. */
export function setMemoryStatus(db, tokenizer, id, status, { reason = null, now = Date.now(), projectId = null } = {}) {
  if (!['active', 'stale', 'archived', 'tombstone'].includes(status)) {
    throw new Error(`evolve: unknown memory status ${status}`);
  }
  const row = getMemory(db, id, { projectId });
  if (!row) throw new Error(`evolve: memory ${id} not found`);
  db.tx((h) => {
    h.run(
      'UPDATE memory SET status = ?, updated_at = ?, deleted_at = ?, deleted_reason = ? WHERE id = ?',
      status,
      now,
      status === 'tombstone' ? now : null,
      status === 'tombstone' ? reason : row.deleted_reason,
      id,
    );
    if (status === 'active' || status === 'stale') {
      indexMemory(h, tokenizer, { id, title: row.title, body: row.body, tags: row.tags });
    } else {
      unindexMemory(h, id);
    }
  });
  return db.get('SELECT * FROM memory WHERE id = ?', id);
}

/** Restore a previous revision (used by rollback and by conflict resolution). */
export function restoreRevision(db, tokenizer, { id, version, now = Date.now(), actor = 'system', projectId = null }) {
  const current = getMemory(db, id, { projectId });
  if (!current) throw new Error(`evolve: memory ${id} not found`);
  const rev = db.get('SELECT * FROM memory_rev WHERE memory_id = ? AND version = ?', id, version);
  if (!rev) throw new Error(`evolve: revision ${id}@${version} not found`);
  const nextVersion = Number(current.version) + 1;
  db.tx((h) => {
    h.run(
      'UPDATE memory SET title = ?, body = ?, tags = ?, version = ?, status = ?, updated_at = ?, deleted_at = NULL, deleted_reason = NULL, norm_key = ? WHERE id = ?',
      rev.title,
      rev.body,
      rev.tags,
      nextVersion,
      'active',
      now,
      fingerprint(rev.title, rev.body),
      id,
    );
    h.run(
      `INSERT INTO memory_rev(memory_id, version, title, body, tags, change, created_at, created_by, hash)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      id,
      nextVersion,
      rev.title,
      rev.body,
      rev.tags,
      `restore:${version}`,
      now,
      actor,
      rev.hash,
    );
    indexMemory(h, tokenizer, { id, title: rev.title, body: rev.body, tags: rev.tags });
  });
  return db.get('SELECT * FROM memory WHERE id = ?', id);
}

/** Physical delete. Only reachable through an explicitly confirmed purge. */
export function purgeMemory(db, id, { projectId = null } = {}) {
  const row = getMemory(db, id, { projectId });
  if (!row) return null;
  db.tx((h) => {
    unindexMemory(h, id);
    h.run('DELETE FROM memory WHERE id = ?', id);
  });
  return row;
}

/**
 * Fetch one memory. When projectId is given, a row from another project
 * reads as not-found: model/proposal paths must never reach across the
 * project boundary by guessing an id. User-facing panel/command paths
 * omit projectId on purpose (the user owns every project).
 */
export function getMemory(db, id, { projectId = null } = {}) {
  const row = db.get('SELECT * FROM memory WHERE id = ?', id);
  if (!row) return row;
  if (projectId != null && row.project_id !== projectId) return undefined;
  return row;
}

export function listMemories(db, projectId, { status = ['active', 'stale'], limit = 50, kind = null } = {}) {
  const placeholders = status.map(() => '?').join(',');
  const args = [projectId, ...status];
  let sql = `SELECT * FROM memory WHERE project_id = ? AND status IN (${placeholders})`;
  if (kind) {
    sql += ' AND kind = ?';
    args.push(kind);
  }
  sql += ' ORDER BY heat DESC, updated_at DESC LIMIT ?';
  args.push(limit);
  return db.all(sql, ...args);
}

/** Contradiction is recorded as a link; nothing is overwritten. */
export function markConflict(db, fromId, toId, { weight = 1, actor = 'patrol', now = Date.now(), projectId = null } = {}) {
  if (projectId != null && (!getMemory(db, fromId, { projectId }) || !getMemory(db, toId, { projectId }))) {
    throw new Error('evolve: conflict link crosses the project boundary');
  }
  db.run(
    `INSERT INTO memory_link(from_id, to_id, rel, weight, created_at, created_by)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(from_id, to_id, rel) DO UPDATE SET weight = MAX(weight, excluded.weight)`,
    fromId,
    toId,
    'contradicts',
    weight,
    now,
    actor,
  );
  return db.all(
    `SELECT * FROM memory_link WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)`,
    fromId,
    toId,
    toId,
    fromId,
  );
}

export function linkMemories(db, fromId, toId, rel = 'relates', { weight = 1, actor = 'patrol', now = Date.now(), projectId = null } = {}) {
  if (projectId != null && (!getMemory(db, fromId, { projectId }) || !getMemory(db, toId, { projectId }))) {
    throw new Error('evolve: memory link crosses the project boundary');
  }
  db.run(
    `INSERT INTO memory_link(from_id, to_id, rel, weight, created_at, created_by)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(from_id, to_id, rel) DO UPDATE SET weight = MAX(weight, excluded.weight)`,
    fromId,
    toId,
    rel,
    weight,
    now,
    actor,
  );
}

/**
 * Age out memories and decay heat. Pinned rows are never demoted; archived
 * rows keep their bytes and can be restored by an explicit command.
 */
export function lifecyclePass(db, cfg, { projectId = null, now = Date.now(), limit = 500 } = {}) {
  const staleMs = cfg.memory.staleAfterDays * 86_400_000;
  const archiveMs = cfg.memory.archiveAfterDays * 86_400_000;
  const halfLife = Math.max(1, cfg.memory.decayHalfLifeDays) * 86_400_000;
  // Oldest first: without ORDER BY the LIMIT window can starve the same
  // rows forever while newer rows keep being re-scanned.
  const rows = projectId
    ? db.all('SELECT * FROM memory WHERE project_id = ? AND status IN (\'active\',\'stale\') ORDER BY updated_at ASC LIMIT ?', projectId, limit)
    : db.all('SELECT * FROM memory WHERE status IN (\'active\',\'stale\') ORDER BY updated_at ASC LIMIT ?', limit);

  const report = { decayed: 0, staled: 0, archived: 0 };
  for (const row of rows) {
    const anchor = Number(row.last_hit_at) || Number(row.updated_at) || Number(row.created_at);
    const age = Math.max(0, now - anchor);
    if (!row.pinned) {
      const decayed = Number(row.heat) * Math.pow(0.5, age / halfLife);
      if (Math.abs(decayed - Number(row.heat)) > 0.001) {
        db.run('UPDATE memory SET heat = ? WHERE id = ?', decayed, row.id);
        report.decayed += 1;
      }
    }
    // Pinned rows and standing preferences never age out automatically;
    // only an explicit user/proposal action retires them.
    if (row.pinned || row.kind === 'preference') continue;
    if (row.status === 'active' && age > staleMs) {
      db.run('UPDATE memory SET status = \'stale\' WHERE id = ?', row.id);
      report.staled += 1;
    } else if (row.status === 'stale' && age > archiveMs) {
      db.tx((h) => {
        h.run('UPDATE memory SET status = \'archived\' WHERE id = ?', row.id);
        unindexMemory(h, row.id);
      });
      report.archived += 1;
    }
  }
  return report;
}

export function memoryStats(db, projectId = null) {
  const where = projectId ? 'WHERE project_id = ?' : '';
  const args = projectId ? [projectId] : [];
  const byStatus = db.all(`SELECT status, COUNT(*) AS n FROM memory ${where} GROUP BY status`, ...args);
  const byKind = db.all(`SELECT kind, COUNT(*) AS n FROM memory ${where} GROUP BY kind`, ...args);
  const fts = db.get('SELECT COUNT(*) AS n FROM memory_fts');
  const grams = db.get('SELECT COUNT(*) AS n FROM memory_bigram');
  return {
    byStatus: Object.fromEntries(byStatus.map((row) => [row.status, Number(row.n)])),
    byKind: Object.fromEntries(byKind.map((row) => [row.kind, Number(row.n)])),
    ftsRows: Number(fts?.n ?? 0),
    bigramRows: Number(grams?.n ?? 0),
  };
}

export function pinMemory(db, id, pinned, { now = Date.now(), projectId = null } = {}) {
  const row = getMemory(db, id, { projectId });
  if (!row || row.status === 'tombstone') return null;
  db.run('UPDATE memory SET pinned = ?, updated_at = ? WHERE id = ?', pinned ? 1 : 0, now, row.id);
  return getMemory(db, row.id);
}

const clamp01 = (n) => Math.max(0, Math.min(1, Number(n) || 0));
