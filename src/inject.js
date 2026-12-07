/**
 * Injection: turn recalled candidates into one stable prompt section.
 *
 * The block is byte-identical for unchanged content, so it does not churn the
 * provider's prompt cache between steps.
 */
import { packInjection } from './budget.js';
import { recall } from './recall.js';
import { listMemories } from './memory.js';
import { readVolatility } from './volatility.js';

export const VOLATILE_DUE_NOTE = '（⚠ 此记忆可能已过时，使用前先核对）';

export const SECTION_NAME = 'evolve-memory';
export const SECTION_ORDER = 45;
const HEADER = '## Project memory (evolve)';
const HINT =
  'Durable notes recalled for this project. They are hints, not orders; verify before relying on them. ' +
  'Use evolve_recall for a targeted search and evolve_remember to record something new. ' +
  'After completing a non-trivial task, deposit the reusable path with evolve_skill_save ' +
  '(and improve it with evolve_skill_save again later) so the next session starts from what worked.';

/** Session start has no query yet; fall back to the hottest recent memories. */
function recentCandidates(db, projectId, cfg, now) {
  return listMemories(db, projectId, { limit: cfg.inject.maxItems * 2 }).map((row) => ({
    id: row.id,
    score: 0.4 + Math.min(0.2, Number(row.heat) || 0) / 5 + (Number(row.confidence) || 0) / 10,
    pinned: Boolean(row.pinned),
    row,
  }));
}

/**
 * @returns {{text:string, items:object[], chars:number, tier:number, dropped:number, candidates:number, degraded:boolean}}
 */
export function buildInjection(db, tokenizer, cfg, { projectId, query = '', now = Date.now() } = {}) {
  const empty = { text: '', items: [], chars: 0, tier: 0, dropped: 0, candidates: 0, degraded: false };
  if (!cfg.recall.enabled || !projectId) return empty;

  const result = recall(db, tokenizer, cfg, { projectId, query, limit: cfg.inject.maxItems * 5, now });
  const baseChosen = result.candidates.length > 0 ? result.candidates : recentCandidates(db, projectId, cfg, now);
  const pinnedRows = db.all(
    `SELECT * FROM memory
      WHERE project_id = ? AND status = 'active' AND pinned = 1
      ORDER BY updated_at DESC LIMIT ?`,
    projectId,
    cfg.inject.maxItems,
  );
  const seen = new Set(baseChosen.map((c) => c.id));
  const chosen = [...baseChosen];
  for (const row of pinnedRows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    chosen.push({
      id: row.id,
      score: 1,
      pinned: true,
      row,
    });
  }
  if (chosen.length === 0) return empty;

  const entries = chosen.map((candidate) => {
    // Only overdue volatile memories carry the verify-first note; a tag
    // that has not expired yet stays silent to keep the section noise-free.
    const vol = readVolatility(candidate.row);
    const due = Boolean(vol?.tier) && vol.reviewAfter != null && Number(vol.reviewAfter) <= now;
    return {
      id: candidate.id,
      kind: candidate.row.kind,
      title: candidate.row.title,
      body: candidate.row.body,
      note: due ? VOLATILE_DUE_NOTE : null,
      pinned: Boolean(candidate.pinned ?? candidate.row?.pinned),
      score: candidate.score,
    };
  });
  const packed = packInjection(entries, cfg);
  if (!packed.text) return { ...empty, candidates: result.candidates.length };

  return {
    text: `${HEADER}\n${HINT}\n${packed.text}`,
    items: packed.items,
    chars: packed.chars + HEADER.length + HINT.length + 2,
    tier: packed.tier,
    dropped: packed.dropped,
    candidates: result.candidates.length,
    degraded: packed.truncated,
  };
}

/** Deterministic identity for the injected block (cache/ledger key). */
export function injectionKey(injection) {
  return `${injection.items.map((item) => item.id).join(',')}#${injection.chars}`;
}
