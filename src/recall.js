/**
 * Recall: zero-token coarse filtering.
 *
 * Two independent channels — FTS5 BM25 (jieba-tokenised) and a bigram inverted
 * index — are fused with reciprocal rank fusion. This stage only nominates a
 * candidate pool; it never claims to be the relevance judge.
 */
import { ftsQuery } from './text.js';

const ACTIVE_STATUSES = ['active', 'stale'];
const ALL_SEARCHABLE_STATUSES = ['active', 'stale', 'archived'];

function resolveStatuses(statuses, includeArchived) {
  if (Array.isArray(statuses) && statuses.length > 0) return statuses;
  return includeArchived ? ALL_SEARCHABLE_STATUSES : ACTIVE_STATUSES;
}

export const bm25Confidence = (raw) => {
  // FTS5 bm25() returns a negative number; closer to zero is better.
  const value = Math.abs(Number(raw) || 0);
  return value / (value + 1);
};

/** BM25 channel: returns [{ id, rank, raw }] best first. */
export function searchBm25(db, tokens, { projectId, limit = 40, weights = {}, kind = null, statuses = null, includeArchived = false } = {}) {
  const query = ftsQuery(tokens);
  if (!query) return [];
  const statusList = resolveStatuses(statuses, includeArchived);
  const statusPlaceholders = statusList.map(() => '?').join(',');
  const kindClause = kind ? ' AND m.kind = ?' : '';
  const args = [
    Number(weights.id ?? 0),
    Number(weights.title ?? 3),
    Number(weights.body ?? 1),
    Number(weights.tags ?? 2),
    query,
    projectId,
    ...statusList,
    ...(kind ? [kind] : []),
    limit,
  ];
  const rows = db.all(
    `SELECT memory_fts.memory_id AS id,
            bm25(memory_fts, ?, ?, ?, ?) AS raw
       FROM memory_fts
       JOIN memory m ON m.id = memory_fts.memory_id
      WHERE memory_fts MATCH ?
        AND m.project_id = ?
        AND m.status IN (${statusPlaceholders})${kindClause}
      ORDER BY raw ASC
      LIMIT ?`,
    ...args,
  );
  return rows.map((row, index) => ({ id: row.id, rank: index + 1, raw: Number(row.raw) }));
}

/** Bigram channel: [{ id, rank, overlap }] best first. */
export function searchBigram(db, grams, { projectId, limit = 40, kind = null, statuses = null, includeArchived = false } = {}) {
  const unique = [...new Set(grams)].filter(Boolean).slice(0, 128);
  if (unique.length === 0) return [];
  const placeholders = unique.map(() => '?').join(',');
  const statusList = resolveStatuses(statuses, includeArchived);
  const statusPlaceholders = statusList.map(() => '?').join(',');
  const kindClause = kind ? ' AND m.kind = ?' : '';
  const rows = db.all(
    `SELECT b.memory_id AS id, COUNT(*) AS overlap
       FROM memory_bigram b
       JOIN memory m ON m.id = b.memory_id
      WHERE b.gram IN (${placeholders})
        AND m.project_id = ?
        AND m.status IN (${statusPlaceholders})${kindClause}
      GROUP BY b.memory_id
      ORDER BY overlap DESC, b.memory_id ASC
      LIMIT ?`,
    ...unique,
    projectId,
    ...statusList,
    ...(kind ? [kind] : []),
    limit,
  );
  return rows.map((row, index) => ({ id: row.id, rank: index + 1, overlap: Number(row.overlap) }));
}

const RRF_MAX = (k) => 1 / (k + 1);

/** Reciprocal rank fusion over channel result lists. */
export function fuse(channels, { k = 60 } = {}) {
  const fused = new Map();
  for (const [name, hits] of Object.entries(channels)) {
    for (const hit of hits) {
      const entry = fused.get(hit.id) ?? { id: hit.id, score: 0, channels: {} };
      entry.score += 1 / (k + hit.rank);
      entry.channels[name] = hit.rank;
      fused.set(hit.id, entry);
    }
  }
  const max = RRF_MAX(k) * Object.keys(channels).length;
  return [...fused.values()]
    .map((entry) => ({ ...entry, score: max > 0 ? entry.score / max : 0 }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

/**
 * Full coarse recall for one project. Returns hydrated candidates ordered by
 * fused score, each carrying the memory row plus score breakdown.
 */
export function recall(
  db,
  tokenizer,
  cfg,
  { projectId, query, limit, kind = null, includeArchived = false, now = Date.now() } = {},
) {
  const tokens = tokenizer.tokenize(query);
  const grams = tokenizer.grams(query);
  const cap = Math.min(200, Math.max(1, Number(limit) || cfg.inject.maxItems * 5));
  const bm25 = searchBm25(db, tokens, {
    projectId,
    limit: cfg.recall.bm25Pool,
    weights: cfg.recall.bm25Weights,
    kind,
    includeArchived,
  });
  const bigram = searchBigram(db, grams, { projectId, limit: cfg.recall.bigramPool, kind, includeArchived });
  const fused = fuse({ bm25, bigram }, { k: cfg.recall.rrfK });

  const out = [];
  for (const entry of fused) {
    if (out.length >= cap) break;
    const row = db.get('SELECT * FROM memory WHERE id = ?', entry.id);
    if (!row) continue;
    const relevance = entry.score;
    const heat = Number(row.heat) || 0;
    const confidence = Number(row.confidence) || 0;
    const decay = decayFactor(row, cfg, now);
    const score = relevance * 0.72 + clamp01(heat) * 0.1 + confidence * 0.1 + decay * 0.08;
    if (score < cfg.recall.minScore) continue;
    out.push({
      id: row.id,
      score,
      relevance,
      heat,
      confidence,
      decay,
      channels: entry.channels,
      row,
    });
  }
  out.sort((a, b) => b.score - a.score || b.relevance - a.relevance || a.id.localeCompare(b.id));
  if (includeArchived && out.length < cap) {
    const seen = new Set(out.map((entry) => entry.id));
    const terms = [...new Set([...tokens, ...grams.slice(0, 8)])].filter(Boolean).slice(0, 6);
    if (terms.length > 0) {
      const kindClause = kind ? ' AND kind = ?' : '';
      const likeClause = terms.map(() => '(title LIKE ? OR body LIKE ? OR tags LIKE ?)').join(' OR ');
      const likeArgs = terms.flatMap((t) => {
        const pat = `%${t}%`;
        return [pat, pat, pat];
      });
      const archivedRows = db.all(
        `SELECT * FROM memory
          WHERE project_id = ? AND status = 'archived'${kindClause} AND (${likeClause})
          ORDER BY updated_at DESC LIMIT ?`,
        projectId,
        ...(kind ? [kind] : []),
        ...likeArgs,
        cap - out.length,
      );
      for (const row of archivedRows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        out.push({
          id: row.id,
          score: 0.35,
          relevance: 0.3,
          heat: Number(row.heat) || 0,
          confidence: Number(row.confidence) || 0,
          decay: decayFactor(row, cfg, now),
          channels: { archived: 1 },
          row,
        });
      }
    }
  }
  return { tokens, grams, candidates: out.slice(0, cap) };
}

const clamp01 = (n) => Math.max(0, Math.min(1, Number(n) || 0));

/** Exponential recency decay in [0,1], half-life from config. */
export function decayFactor(row, cfg, now = Date.now()) {
  const halfLifeDays = Math.max(1, Number(cfg.memory.decayHalfLifeDays) || 45);
  const anchor = Number(row.last_hit_at) || Number(row.updated_at) || Number(row.created_at) || now;
  const ageDays = Math.max(0, (now - anchor) / 86_400_000);
  return Math.pow(0.5, ageDays / halfLifeDays);
}

/** Record that these memories were actually used (feeds heat and lifecycle). */
export function touchMemories(db, ids, now = Date.now()) {
  if (!ids || ids.length === 0) return 0;
  let touched = 0;
  db.tx((h) => {
    for (const id of ids) {
      const result = h.run(
        `UPDATE memory
            SET hits = hits + 1,
                last_hit_at = ?,
                heat = MIN(1.0, heat + 0.12)
          WHERE id = ? AND status IN ('active','stale')`,
        now,
        id,
      );
      touched += Number(result.changes) || 0;
    }
  });
  return touched;
}
