/**
 * Reading layer: the optional model-assisted pass over the candidate pool.
 *
 * The coarse stage (BM25 + bigram + RRF) nominates 30–120 candidates for free.
 * This layer asks an auxiliary model to re-rank and synthesise an answer, and
 * it never becomes a hard dependency: rate limits, timeouts and parse failures
 * all degrade back to the deterministic RRF order.
 */
import { runWithPolicy } from './ratelimit.js';

const SYSTEM = [
  'You rank memory candidates for a coding assistant.',
  'For each candidate you keep, output exactly one line:',
  '<id>\t<relevance 0..1>\t<short reason>',
  'Use ids exactly as given. Do not invent candidates. No prose, no markdown, no headings.',
].join('\n');

/** Build the request messages; bodies are clipped so the pool fits the budget. */
export function buildRankRequest(candidates, query, { maxInputChars = 60000, bodyChars = 400 } = {}) {
  const header = `Query: ${String(query ?? '').slice(0, 500)}\n\nCandidates (id | kind | title | body):`;
  const lines = [];
  let used = header.length;
  for (const candidate of candidates) {
    const row = candidate.row ?? candidate;
    const body = String(row.body ?? '').replace(/\s+/g, ' ').slice(0, bodyChars);
    const line = `${row.id} | ${row.kind ?? ''} | ${String(row.title ?? '').slice(0, 160)} | ${body}`;
    if (used + line.length + 1 > maxInputChars) break;
    used += line.length + 1;
    lines.push(line);
  }
  return {
    system: SYSTEM,
    messages: [{ role: 'user', content: [{ type: 'text', text: `${header}\n${lines.join('\n')}` }] }],
    included: lines.length,
  };
}

/** Parse the model's tab-separated ranking; unknown ids and junk lines are dropped. */
export function parseRanking(text, allowedIds) {
  const order = [];
  const seen = new Set();
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/[\t|]+/).map((part) => part.trim());
    if (parts.length < 2) continue;
    const [id, scoreText, ...rest] = parts;
    if (!allowedIds.has(id) || seen.has(id)) continue;
    const score = Number(scoreText.replace(/[,%]/g, ''));
    if (!Number.isFinite(score)) continue;
    seen.add(id);
    order.push({ id, relevance: Math.max(0, Math.min(1, score)), reason: rest.join(' ').slice(0, 120) });
  }
  return order;
}

/** Provider/model identity for an aux request. Host mode omits both so the
 * DSH host resolves its current main model; agnes/custom pass them through. */
export function auxRequestIdentity(cfg) {
  if (cfg?.auxModel?.mode === 'host') return {};
  return { provider: cfg.auxModel.provider, model: cfg.auxModel.model };
}

/** Drain an async iterable of StreamChunks into text + usage. */
export async function collectStream(stream, options) {
  let text = '';
  let usage = null;
  let failure = null;
  for await (const chunk of stream(options)) {
    if (!chunk) continue;
    if (chunk.type === 'text-delta') text += chunk.text;
    else if (chunk.type === 'usage') usage = chunk.usage;
    else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') failure = chunk.reason.failure;
    else if (chunk.type === 'finish' && chunk.reason?.kind === 'aborted') failure = chunk.reason.failure;
  }
  if (failure) {
    const error = new Error(failure.message ?? 'aux call failed');
    error.code = failure.code ?? 'aux_failed';
    error.status = failure.status;
    error.retryAfterMs = failure.providerRetryAfterMs;
    throw error;
  }
  return { text, usage };
}

/**
 * Re-rank candidates with the auxiliary model.
 *
 * @returns {{ok:boolean, mode:'aux'|'rrf', order:object[], answer:string|null,
 *            degraded:string|null, attempts:number, usage:object|null, included:number}}
 */
export async function readCandidates({
  candidates,
  query,
  cfg,
  stream,
  limiter = null,
  sleepFn,
  random,
  onAttempt,
} = {}) {
  const base = {
    ok: true,
    mode: 'rrf',
    order: candidates.map((candidate) => ({ id: candidate.id, relevance: candidate.relevance ?? candidate.score ?? 0, reason: 'rrf' })),
    answer: null,
    degraded: null,
    attempts: 0,
    usage: null,
    included: 0,
  };
  if (!cfg.auxModel.enabled || !stream || candidates.length === 0) return base;

  const request = buildRankRequest(candidates, query, { maxInputChars: cfg.auxModel.maxInputChars });
  const allowed = new Set(candidates.map((candidate) => candidate.id));

  const result = await runWithPolicy(
    async () => {
      const { text, usage } = await collectStream(stream, {
        ...auxRequestIdentity(cfg),
        system: request.system,
        messages: request.messages,
        temperature: cfg.auxModel.temperature,
        maxTokens: 1200,
        purpose: 'evolve-recall-rank',
      });
      const order = parseRanking(text, allowed);
      if (order.length === 0) {
        const error = new Error('aux returned no usable ranking');
        error.code = 'unparsable';
        throw error;
      }
      return { order, usage, text };
    },
    {
      limiter,
      retry: cfg.auxModel.retry,
      timeoutMs: cfg.auxModel.timeoutMs,
      sleepFn,
      random,
      onAttempt,
    },
  );

  if (!result.ok) {
    const degraded = result.degraded;
    if (degraded === 'rate_limited' && cfg.auxModel.onRateLimited === 'defer') {
      return { ...base, ok: false, degraded: 'deferred', attempts: result.attempts, included: request.included, retryAfterMs: result.retryAfterMs };
    }
    return { ...base, ok: false, degraded, attempts: result.attempts, included: request.included };
  }

  const ranked = result.value.order;
  const rankedIds = new Set(ranked.map((entry) => entry.id));
  // Keep RRF order for anything the model omitted: it was still nominated.
  const tail = base.order.filter((entry) => !rankedIds.has(entry.id));
  return {
    ok: true,
    mode: 'aux',
    order: [...ranked, ...tail],
    answer: null,
    degraded: null,
    attempts: result.attempts,
    usage: result.value.usage,
    included: request.included,
  };
}

/** Apply an aux order onto recalled candidates, recomputing the final score. */
export function reorder(candidates, order) {
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const out = [];
  for (const [index, entry] of order.entries()) {
    const candidate = byId.get(entry.id);
    if (!candidate) continue;
    byId.delete(entry.id);
    out.push({
      ...candidate,
      relevance: entry.relevance,
      score: Number((0.25 + entry.relevance * 0.75).toFixed(4)) - index / 1000,
      auxReason: entry.reason ?? null,
    });
  }
  for (const leftover of byId.values()) out.push(leftover);
  return out;
}

function parseJsonObject(text) {
  const raw = String(text ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(raw.slice(start, end + 1));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;

const DRAFT_SYSTEM = [
  'You distil a repeated coding-assistant request into a concise, actionable skill draft.',
  'Output ONLY a single JSON object with keys: "name" (optional kebab-case slug 3-36 chars), "description" (<=120 chars), "whenToUse" (<=200 chars), "steps" (array of 3-6 short imperative strings).',
  'Do not include markdown fences or any text outside the JSON object.',
].join('\n');

const PITFALL_SYSTEM = [
  'You summarise a repeated tool/error pattern into a concise pitfall memory for a coding assistant.',
  'Output ONLY a single JSON object with keys: "title" (<=80 chars), "body" (<=400 chars, actionable cause + prevention).',
  'Do not include markdown fences or any text outside the JSON object.',
].join('\n');

/**
 * Synthesise a structured skill draft from a repeated demand sample using auxModel.
 * Degrades cleanly to `{ ok: false, mode: 'deterministic', degraded }` on any failure.
 */
export async function draftSkillWithAux({
  sample,
  count = null,
  steps = null,
  toolSig = null,
  feedbackNotes = null,
  cfg,
  stream,
  limiter = null,
  sleepFn,
  random,
} = {}) {
  if (!cfg?.auxModel?.enabled || !stream || !sample) {
    return { ok: false, mode: 'deterministic', degraded: !cfg?.auxModel?.enabled ? 'disabled' : 'no-stream', draft: null, usage: null };
  }
  const parts = [`Repeated request (${count ?? 'multiple'} times):\n${String(sample).slice(0, 1000)}`];
  if (toolSig) parts.push(`Observed tool signature: ${toolSig}`);
  if (Array.isArray(steps) && steps.length > 0) {
    parts.push(`Verified successful steps:\n${steps.slice(0, 8).map((s, i) => `${i + 1}. ${s}`).join('\n')}`);
  }
  if (Array.isArray(feedbackNotes) && feedbackNotes.length > 0) {
    parts.push(`User feedback notes: ${feedbackNotes.slice(0, 3).join(' | ')}`);
  }
  const prompt = parts.join('\n\n');
  const result = await runWithPolicy(
    async () => {
      const { text, usage } = await collectStream(stream, {
        ...auxRequestIdentity(cfg),
        system: DRAFT_SYSTEM,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        temperature: cfg.auxModel.temperature,
        maxTokens: 600,
        purpose: 'evolve-reflect-skill',
      });
      const parsed = parseJsonObject(text);
      const rawName = String(parsed?.name ?? '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
      const name = SKILL_SLUG_RE.test(rawName) ? rawName : null;
      const description = String(parsed?.description ?? '').trim().slice(0, 120);
      const whenToUse = String(parsed?.whenToUse ?? '').trim().slice(0, 200);
      const steps = Array.isArray(parsed?.steps)
        ? parsed.steps.map((s) => String(s ?? '').trim()).filter(Boolean).slice(0, 6)
        : [];
      if (!description || steps.length === 0) {
        const error = new Error('aux returned unusable skill draft');
        error.code = 'unparsable';
        throw error;
      }
      return { name, description, whenToUse, steps, usage };
    },
    {
      limiter,
      retry: cfg.auxModel.retry,
      timeoutMs: cfg.auxModel.timeoutMs,
      sleepFn,
      random,
    },
  );
  if (!result.ok) {
    return { ok: false, mode: 'deterministic', degraded: result.degraded, attempts: result.attempts, draft: null, usage: null };
  }
  return {
    ok: true,
    mode: 'aux',
    degraded: null,
    attempts: result.attempts,
    usage: result.value.usage,
    draft: {
      name: result.value.name,
      description: result.value.description,
      whenToUse: result.value.whenToUse,
      steps: result.value.steps,
    },
  };
}

/**
 * Summarise a repeated error signal into an actionable pitfall memory via auxModel.
 */
export async function summarizePitfallWithAux({ sample, count = null, cfg, stream, limiter = null, sleepFn, random } = {}) {
  if (!cfg?.auxModel?.enabled || !stream || !sample) {
    return { ok: false, mode: 'deterministic', degraded: !cfg?.auxModel?.enabled ? 'disabled' : 'no-stream', pitfall: null, usage: null };
  }
  const prompt = `Repeated error (${count ?? 'multiple'} times):\n${String(sample).slice(0, 1200)}`;
  const result = await runWithPolicy(
    async () => {
      const { text, usage } = await collectStream(stream, {
        ...auxRequestIdentity(cfg),
        system: PITFALL_SYSTEM,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        temperature: cfg.auxModel.temperature,
        maxTokens: 320,
        purpose: 'evolve-reflect-pitfall',
      });
      const parsed = parseJsonObject(text);
      const title = String(parsed?.title ?? '').trim().slice(0, 80);
      const body = String(parsed?.body ?? '').trim().slice(0, 400);
      if (!title || !body) {
        const error = new Error('aux returned unusable pitfall');
        error.code = 'unparsable';
        throw error;
      }
      return { title, body, usage };
    },
    {
      limiter,
      retry: cfg.auxModel.retry,
      timeoutMs: cfg.auxModel.timeoutMs,
      sleepFn,
      random,
    },
  );
  if (!result.ok) {
    return { ok: false, mode: 'deterministic', degraded: result.degraded, attempts: result.attempts, pitfall: null, usage: null };
  }
  return {
    ok: true,
    mode: 'aux',
    degraded: null,
    attempts: result.attempts,
    usage: result.value.usage,
    pitfall: {
      title: result.value.title,
      body: result.value.body,
    },
  };
}
