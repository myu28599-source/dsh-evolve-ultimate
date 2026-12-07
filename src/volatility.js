/**
 * Volatile-memory classification: some memories rot — versions change,
 * prices move, "the best X" stops being the best. This module tags those
 * memories deterministically (no model call), gives each tag an expiry, and
 * powers the patrol's review proposals plus the injection "verify first"
 * note. Tagging never deletes or demotes a memory by itself; the only
 * consequence is a periodic human review.
 */

const DAY_MS = 86_400_000;

/* ------------------------------------------------------------------ */
/* content signals                                                     */
/* ------------------------------------------------------------------ */

const SIGNALS = [
  // Semantic version numbers, ranges and pre-release tags.
  ['version', /(?:[>=<~^]\s*)?\bv?\d+\.\d+(?:\.\d+)?(?:[-.](?:alpha|beta|rc|pre|dev)\.?\d*)?\b/i],
  // ISO-ish dates and Chinese year/month mentions.
  ['date', /\b20\d{2}[-/.]\d{1,2}(?:[-/.]\d{1,2})?\b|20\d{2}\s*年(?:\s*\d{1,2}\s*月)?/],
  // Money, quotas and pricing language.
  ['price', /[¥$€£]\s?\d|\d+(?:\.\d+)?\s*(?:元|美元|欧元|credits?|tokens?)\b|价格|价钱|收费|付费|免费|额度|报价|订阅价/i],
  // URLs, domain-like endpoints and versioned API paths.
  ['url', /https?:\/\/[^\s)]+|\b[a-z0-9-]+\.(?:com|cn|io|dev|ai|net|org)\b|\/v\d+\//i],
  // "As of now" language — true today, suspect tomorrow.
  ['temporal', /目前|暂时|当前|现阶段|现行|如今|截至|最近|now|currently|as of|at present/i],
  // Rankings and recommendations age fastest of all.
  ['superlative', /最好|最强|最快|最便宜|最佳|首选|推荐|第一名|best|fastest|cheapest|recommended|top[- ]rated/i],
  // Model / provider names and provider/model pairs.
  [
    'model-name',
    /\b(?:agnes|deepseek|openai|anthropic|mistral|alibaba)\/[a-z0-9][a-z0-9.\-_]*|\b(?:agnes|deepseek|gpt-?\d|claude|llama|qwen|gemini|mistral|mixtral|sdxl|flux|lora)\b/i,
  ],
];

/** Signals that mean the content can be wrong within weeks, not months. */
const SHORT_SIGNALS = new Set(['version', 'price', 'superlative', 'model-name']);
/** Anything that smells like an external tool/API surface (for procedures). */
const EXTERNAL_TOOL_RE = /https?:\/\/|\/v\d+\/|\b(?:api|sdk|cli|npm|pip|docker|ollama|comfyui)\b/i;

function signalHits(text) {
  const reasons = [];
  for (const [code, re] of SIGNALS) {
    if (re.test(text)) reasons.push(code);
  }
  return reasons;
}

function tagSet(tags) {
  return new Set(
    String(tags ?? '')
      .split(/[\s,，;；]+/)
      .map((tag) => tag.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * Pure classifier: {kind, title, body, tags} → {tier, reasons}.
 * tier 'short' ≈ re-check within weeks, 'medium' ≈ within a quarter,
 * null = no expiry expected. Manual tags win: 'permanent'/'stable' force
 * null, 'volatile' forces at least medium.
 */
export function classifyVolatility({ kind = 'fact', title = '', body = '', tags = '' } = {}) {
  const tagsLower = tagSet(tags);
  if (tagsLower.has('permanent') || tagsLower.has('stable')) {
    return { tier: null, reasons: ['tag:permanent'] };
  }
  const text = `${title ?? ''}\n${body ?? ''}\n${tags ?? ''}`;
  const reasons = signalHits(text);
  const has = (code) => reasons.includes(code);

  let tier = null;
  if (reasons.some((code) => SHORT_SIGNALS.has(code))) tier = 'short';
  else if (has('date') || has('url') || has('temporal')) tier = 'medium';

  if (kind === 'env') {
    reasons.push('kind:env');
    if (!tier) tier = 'medium';
  } else if (kind === 'procedure' && !tier && (EXTERNAL_TOOL_RE.test(text) || has('model-name'))) {
    reasons.push('kind:procedure-external');
    tier = 'medium';
  } else if (kind === 'pitfall' && tier === 'short') {
    // A pitfall tied to one version usually outlives that version; only a
    // bare version signal demotes it to medium instead of short.
    const shortHits = reasons.filter((code) => SHORT_SIGNALS.has(code));
    if (shortHits.length === 1 && shortHits[0] === 'version') tier = 'medium';
  }

  if (tagsLower.has('volatile')) {
    reasons.push('tag:volatile');
    if (!tier) tier = 'medium';
  }
  return { tier, reasons };
}

/* ------------------------------------------------------------------ */
/* meta_json storage                                                   */
/* ------------------------------------------------------------------ */

export function tierDays(cfg, tier) {
  if (tier === 'short') return Math.max(1, Math.trunc(Number(cfg?.volatility?.shortDays) || 30));
  if (tier === 'medium') return Math.max(1, Math.trunc(Number(cfg?.volatility?.mediumDays) || 90));
  return 0;
}

/** Parse the volatility block out of a memory row (or a raw meta object). */
export function readVolatility(row) {
  if (!row) return null;
  let meta = row;
  if (typeof row.meta_json === 'string') {
    try {
      meta = JSON.parse(row.meta_json || '{}');
    } catch {
      return null;
    }
  } else if (row.meta && typeof row.meta === 'object') {
    meta = row.meta;
  }
  const vol = meta?.volatility;
  if (!vol || typeof vol !== 'object' || !('tier' in vol)) return null;
  return vol;
}

function parseMeta(row) {
  try {
    const parsed = JSON.parse(row?.meta_json || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Write (or clear, when vol is null) the volatility block of one memory. */
export function writeVolatilityMeta(db, id, vol) {
  const row = db.get('SELECT * FROM memory WHERE id = ?', id);
  if (!row) return null;
  const meta = parseMeta(row);
  if (vol == null) delete meta.volatility;
  else meta.volatility = vol;
  db.run('UPDATE memory SET meta_json = ? WHERE id = ?', JSON.stringify(meta), id);
  return db.get('SELECT * FROM memory WHERE id = ?', id);
}

/** Build a fresh volatility block for a tier (null tier = manually stable). */
export function buildVolatility({ tier, reasons = [], now = Date.now(), cfg = {}, manual = false, base = null }) {
  return {
    tier: tier ?? null,
    reasons: Array.isArray(reasons) ? reasons : [],
    classifiedAt: base?.classifiedAt ?? now,
    reviewAfter: tier ? now + tierDays(cfg, tier) * DAY_MS : null,
    lastVerifiedAt: base?.lastVerifiedAt ?? null,
    manual: Boolean(manual),
  };
}

/**
 * Human override from the panel/tools: tier 'short'|'medium', or null for
 * "manually judged stable". Always recorded with manual:true so automatic
 * reclassification never overwrites a human decision.
 */
export function setMemoryVolatility(db, id, tierOrNull, { now = Date.now(), cfg = {} } = {}) {
  if (tierOrNull != null && tierOrNull !== 'short' && tierOrNull !== 'medium') {
    throw new Error(`evolve: unknown volatility tier ${tierOrNull}`);
  }
  const row = db.get('SELECT * FROM memory WHERE id = ?', id);
  if (!row) return null;
  const vol = buildVolatility({ tier: tierOrNull, reasons: ['manual'], now, cfg, manual: true });
  return writeVolatilityMeta(db, id, vol);
}

/* ------------------------------------------------------------------ */
/* patrol side: what is due, and backfilling old rows                  */
/* ------------------------------------------------------------------ */

function scopedRows(db, projectId, limit) {
  const scope = projectId ? 'AND project_id = ?' : '';
  const args = projectId ? [projectId, limit] : [limit];
  return db.all(
    `SELECT * FROM memory WHERE status IN ('active','stale') ${scope} ORDER BY updated_at ASC LIMIT ?`,
    ...args,
  );
}

/** Tagged memories whose review deadline has passed. */
export function dueVolatileMemories(db, { now = Date.now(), projectId = null, limit = 200 } = {}) {
  return scopedRows(db, projectId, limit).filter((row) => {
    const vol = readVolatility(row);
    return Boolean(vol?.tier) && vol.reviewAfter != null && Number(vol.reviewAfter) <= now;
  });
}

/**
 * Backfill sweep for rows written before volatility existed (or with the
 * classifier off): classify them now; the review clock is anchored at the
 * row's own updated_at, so an old row becomes due immediately instead of
 * getting a free extra cycle. Capped per pass so a legacy store does not
 * flood the proposal queue in one patrol.
 */
export function backfillVolatileTags(db, cfg, { now = Date.now(), projectId = null, limit = 10 } = {}) {
  const tagged = [];
  for (const row of scopedRows(db, projectId, 500)) {
    if (tagged.length >= limit) break;
    if (readVolatility(row)) continue; // already tagged (incl. manual-stable)
    const { tier, reasons } = classifyVolatility({ kind: row.kind, title: row.title, body: row.body, tags: row.tags });
    if (!tier) continue;
    const anchor = Number(row.updated_at) || now;
    if (now - anchor <= tierDays(cfg, tier) * DAY_MS) continue; // not old enough to be due yet
    const vol = {
      tier,
      reasons,
      classifiedAt: now,
      reviewAfter: anchor + tierDays(cfg, tier) * DAY_MS,
      lastVerifiedAt: null,
      manual: false,
    };
    writeVolatilityMeta(db, row.id, vol);
    tagged.push({ id: row.id, tier, reasons });
  }
  return tagged;
}
