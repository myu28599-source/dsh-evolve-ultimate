/**
 * Reflection layer.
 *
 * Two sources feed it: the immediate hook (a session ended or reached its turn
 * budget) and the scheduler backstop (a session that went quiet without a
 * close). Both funnel into the same idempotent proposals, and every proposal
 * carries the evidence that produced it.
 *
 * The current pass is deterministic — repeated errors become pitfalls,
 * repeated demands become a skill draft, maintenance runs the lifecycle. A
 * model-assisted pass can replace the composers without touching the queue,
 * because quality is a property of the payload, not of the trigger.
 */
import { createProposal } from './proposal.js';
import { proposeNativeSkillReviews, proposeSkillUpdates } from './skill-audit.js';
import { consumeSignal, hotSignals } from './signals.js';
import { auditSkills, findSimilarSkill, getSkill, SKILL_NAME_RE } from './skills.js';
import { lifecyclePass, listMemories, markConflict, similarity } from './memory.js';
import { backfillVolatileTags, dueVolatileMemories, readVolatility } from './volatility.js';
import { pruneLedger } from './ledger.js';
import { fingerprint } from './text.js';
import { newId } from './ids.js';
import { markTracesDistilled, mineRecoveryPitfalls, mineTrajectoryPatterns } from './trajectory.js';

const PREF_STRONG_RE =
  /(?:^|[，。；,;\s])(?:以后|今后|记住|请记住|默认用|默认使用|始终用|始终使用|每次都|统一用|不要用.+?(?:改用|要用|用)|别用.+?(?:改用|要用|用)|always\s+use|never\s+use|from\s+now\s+on|remember\s+to\s+(?:use|always|never)|prefer\s+\S+\s+over\s+\S+)/i;
const PREF_SOFT_RE =
  /(?:^|[，。；,;\s])(?:请用中文|用中文回复|用英文回复|少说废话|先给方案|先确认再改|回复简短|回答简洁|reply\s+in\s+(?:chinese|english)|keep\s+answers?\s+(?:concise|brief|short))/i;
const QUESTION_LIKE_RE =
  /(?:[?？]$|(?:吗|呢|么)[。！!\s]*$|还是|更好|好不好|行不行|是不是|能不能|要不要|有没有|可不可以|值不值得|是否|哪个|哪款|哪种|哪些|什么|怎么|如何|为什么|为啥|\b(?:which|should\s+i|is\s+it\s+better|would\s+you\s+recommend|do\s+you\s+think)\b)/i;
const NON_PREF_TASK_RE =
  /(?:evolve_remember|evolve_skill_save|evolve_forget|evolve_propose|临时测试|测试记忆|一条测试|临时.{0,6}记忆|测试完即删|验收测试)/i;
const SECRET_LIKE_RES = [
  /(?:^|[^A-Za-z0-9])sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /-----BEGIN\s+[A-Z ]+PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\b(?:api[_-]?key|secret|token|password|passwd|pwd|authorization)\s*[:=]\s*["']?[^\s"']{8,}/i,
];
const containsSecret = (value) => SECRET_LIKE_RES.some((re) => re.test(String(value ?? '')));

/**
 * Extract an explicit, durable user preference or correction from a human prompt.
 * Returns null for questions, noisy snippets, one-off tool/test commands, or secret-bearing text.
 */
export function extractUserPreference(text) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (raw.length < 6 || raw.length > 240) return null;
  if (QUESTION_LIKE_RE.test(raw)) return null;
  if (NON_PREF_TASK_RE.test(raw)) return null;
  if (containsSecret(raw)) return null;
  const isStrong = PREF_STRONG_RE.test(raw);
  const isSoft = !isStrong && PREF_SOFT_RE.test(raw);
  if (!isStrong && !isSoft) return null;
  const clean = raw.replace(/^(?:以后|今后|请记住|记住|from\s+now\s+on[,:\s]*|remember\s+to\s+)/i, '').trim() || raw;
  const title = `用户偏好：${clean.slice(0, 40)}${clean.length > 40 ? '…' : ''}`;
  return {
    title,
    body: raw.slice(0, 200),
    tags: 'preference user-habit auto-evolved',
    confidence: isStrong ? 0.8 : 0.72,
    strong: isStrong,
  };
}

/** Record one closed turn for a session (drives backlog detection). */
export function noteTurn(db, { sessionId, projectId, turns = 1, now = Date.now() }) {
  if (!sessionId) return null;
  const existing = db.get('SELECT * FROM reflect_log WHERE session_id = ?', sessionId);
  if (!existing) {
    db.run(
      'INSERT INTO reflect_log(session_id, project_id, turns, reflected_turns, first_at, last_at) VALUES (?,?,?,0,?,?)',
      sessionId,
      projectId ?? null,
      turns,
      now,
      now,
    );
  } else {
    db.run(
      'UPDATE reflect_log SET turns = turns + ?, last_at = ?, project_id = COALESCE(?, project_id) WHERE session_id = ?',
      turns,
      now,
      projectId ?? null,
      sessionId,
    );
  }
  return db.get('SELECT * FROM reflect_log WHERE session_id = ?', sessionId);
}

function hasOpenProposal(db, kind, needle) {
  return Boolean(
    db.get(
      `SELECT id FROM proposal
        WHERE kind = ? AND status IN ('pending','approved') AND payload_json LIKE ? ESCAPE '\\'
        LIMIT 1`,
      kind,
      `%"${escapeLike(needle)}"%`,
    ),
  );
}

/**
 * Escape the LIKE metacharacters in a literal needle. Error samples carry `_`
 * (`FS_EDIT_NOT_FOUND`), which would otherwise match any character and make
 * the dedupe check fire for an unrelated row.
 */
function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Whether this project already holds a live memory with exactly this title. */
function hasMemoryTitled(db, projectId, title) {
  return Boolean(
    db.get(
      `SELECT id FROM memory
        WHERE project_id = ? AND title = ? AND status <> 'tombstone'
        LIMIT 1`,
      projectId,
      title,
    ),
  );
}

/**
 * Marker written to `demand_signal.consumed_by` when a signal was folded into
 * an existing proposal instead of producing a new one. Any non-null value
 * retires the signal from `hotSignals`; this one says why.
 */
const DEDUPE_CONSUMED_BY = 'dedupe:existing-proposal';
const FILTERED_CONSUMED_BY = 'filtered:extract-rejected';

const shortHash = (value) => fingerprint(value).slice(0, 6);

function slugFromSample(sample, hash) {
  const words = String(sample ?? '')
    .toLowerCase()
    .match(/[a-z][a-z0-9]{1,12}/g);
  if (!words || words.length === 0) return `task-${hash}`;
  const candidate = `${words.slice(0, 3).join('-')}-${hash}`.slice(0, 48);
  return SKILL_NAME_RE.test(candidate) ? candidate : `task-${hash}`;
}

function skillDraft(sample, auxDraft = null, observedSteps = null, meta = {}) {
  const hash = shortHash(sample);
  const name = auxDraft?.name && SKILL_NAME_RE.test(auxDraft.name) ? auxDraft.name : slugFromSample(sample, hash);
  if (auxDraft && auxDraft.description && Array.isArray(auxDraft.steps) && auxDraft.steps.length > 0) {
    const description = String(auxDraft.description).slice(0, 120);
    const whenToUse = String(auxDraft.whenToUse || `Repeat of an earlier request: ${description}`).slice(0, 200);
    const stepsLines = auxDraft.steps.map((step, index) => `${index + 1}. ${step}`);
    const content = [
      `# ${name}`,
      '',
      '## When to use',
      whenToUse,
      '',
      '## Steps',
      ...stepsLines,
      '',
      '> Draft synthesised by dsh-evolve-ultimate (auxModel) from a repeated request. Review before pinning.',
    ].join('\n');
    return { name, description, whenToUse, content, mode: 'aux', hasRealSteps: true };
  }
  const description = String(sample ?? 'repeated task').slice(0, 120);
  const whenToUse = `Repeat of an earlier request: ${description}`.slice(0, 200);
  const hasObserved = Array.isArray(observedSteps) && observedSteps.length >= 2;
  // A draft without real, observed steps is a placeholder: the model cannot
   // follow "fill in after review" steps, so depositing it only adds noise to
   // the catalog. Only trajectory-backed or aux-synthesised drafts carry
   // enough content to earn a skill proposal.
  if (!hasObserved) {
    return { name, description, whenToUse, content: '', mode: 'deterministic', hasRealSteps: false };
  }
  const stepsLines = hasObserved
    ? observedSteps.map((step, index) => `${index + 1}. ${step}`)
    : [
        '1. Confirm the request matches the trigger above.',
        '2. Follow the procedure that worked last time (fill in after review).',
        '3. Verify the result before reporting it.',
      ];
  const footer = hasObserved
    ? `> Distilled from ${meta.count ?? 'multiple'} verified trajectory run(s) (${meta.toolSig ?? 'workflow'}). Review before pinning.`
    : '> Draft raised by dsh-evolve-ultimate from a repeated request. Review and rewrite the steps before pinning it.';
  const content = [
    `# ${name}`,
    '',
    '## When to use',
    whenToUse,
    '',
      '## Steps',
      ...stepsLines,
      '',
      footer,
    ].join('\n');
  return { name, description, whenToUse, content, mode: 'trajectory', hasRealSteps: true };
}

/**
 * Reflect one session. Idempotent: a session already reflected up to its
 * current turn count is skipped.
 */
export function reflectSession({ db, cfg, tokenizer, now = Date.now() }, { sessionId, turns, invalidate = null, overrides = null } = {}) {
  const log = db.get('SELECT * FROM reflect_log WHERE session_id = ?', sessionId);
  if (!log) return { ok: true, skipped: true, reason: 'unknown-session' };
  const targetTurns = Number(turns ?? log.turns);
  if (targetTurns <= Number(log.reflected_turns)) {
    return { ok: true, skipped: true, reason: 'already-reflected', turns: Number(log.reflected_turns) };
  }
  const projectId = log.project_id ?? null;
  const deps = { tokenizer, invalidate };

  const errors = hotSignals(db, { projectId, kind: 'error', minCount: 3, limit: 10 });
  const preferences = projectId ? hotSignals(db, { projectId, kind: 'preference', minCount: 1, limit: 8 }) : [];
  const demands = hotSignals(db, {
    projectId: projectId ?? undefined,
    kind: 'demand',
    minCount: cfg.skills.autoCreate.minRepeat,
    limit: 10,
  });

  const proposals = [];
  for (const signal of preferences) {
    const sample = String(signal.sample ?? signal.norm_key);
    if (containsSecret(sample)) {
      if (signal.id) consumeSignal(db, signal.id, FILTERED_CONSUMED_BY);
      continue;
    }
    const parsed = extractUserPreference(sample);
    if (!parsed) {
      if (signal.id) consumeSignal(db, signal.id, FILTERED_CONSUMED_BY);
      continue;
    }
    const title = parsed.title;
    if (hasOpenProposal(db, 'memory_write', title)) continue;
    const created = createProposal(
      db,
      cfg,
      {
        kind: 'memory_write',
        projectId,
        origin: 'reflect',
        sessionId,
        confidence: Math.min(0.95, parsed.confidence + Math.min(0.15, (Number(signal.count) - 1) * 0.05)),
        evidence: [{ quote: parsed.body, count: Number(signal.count) }],
        payload: {
          kind: 'preference',
          title,
          body: parsed.body,
          tags: parsed.tags,
        },
      },
      deps,
    );
    if (created.ok) {
      proposals.push(created.proposal.id);
      if (signal.id) consumeSignal(db, signal.id, created.proposal.id);
    }
  }
  for (const signal of errors) {
    const sample = String(signal.sample ?? signal.norm_key);
    if (!projectId) break;
    const auxPitfall = overrides?.pitfalls?.get(signal.norm_key) ?? null;
    // The title carries the whole failing pair. Splitting on ':' used to reduce
    // every tool's failure to the bare `重复错误：tool`, so distinct errors
    // piled into one indistinguishable proposal (and into one memory).
    const title = auxPitfall?.title || `重复错误：${sample.slice(0, 48)}`;
    // One memory per distinct failure: an open or applied proposal for this
    // exact title already carries it, and re-proposing only churns the queue.
    if (hasOpenProposal(db, 'memory_write', title)) {
      if (signal.id) consumeSignal(db, signal.id, DEDUPE_CONSUMED_BY);
      continue;
    }
    // The memory may already be here from an earlier round. Writing it again
    // would only produce a dedupe no-op, so retire the signal instead.
    if (hasMemoryTitled(db, projectId, title)) {
      if (signal.id) consumeSignal(db, signal.id, DEDUPE_CONSUMED_BY);
      continue;
    }
    const created = createProposal(
      db,
      cfg,
      {
        kind: 'memory_write',
        projectId,
        origin: 'reflect',
        sessionId,
        confidence: auxPitfall ? 0.72 : 0.6,
        evidence: [{ quote: sample, count: Number(signal.count) }],
        payload: {
          kind: 'pitfall',
          title,
          body:
            auxPitfall?.body ||
            `同一工具/错误组合在本项目出现 ${signal.count} 次：${sample}。失败两次就停下来复盘前置条件，不要继续重试同一路径。`,
          tags: 'pitfall repeated-error',
        },
      },
      deps,
    );
    if (created.ok) {
      proposals.push(created.proposal.id);
      if (signal.id) consumeSignal(db, signal.id, created.proposal.id);
    }
  }

  for (const signal of demands) {
    const sample = String(signal.sample ?? signal.norm_key);
    const auxDraft = overrides?.skills?.get(signal.norm_key) ?? null;
    const draft = skillDraft(sample, auxDraft);
    if (!draft.hasRealSteps) {
      if (signal.id) consumeSignal(db, signal.id, FILTERED_CONSUMED_BY);
      continue;
    }
    const existing = getSkill(db, draft.name);
    if (existing && existing.status !== 'tombstone') continue;
    if (hasOpenProposal(db, 'skill_create', draft.name)) continue;
    if (findSimilarSkill(db, draft.content, { projectId })) {
      if (signal.id) consumeSignal(db, signal.id, DEDUPE_CONSUMED_BY);
      continue;
    }
    const created = createProposal(
      db,
      cfg,
      {
        kind: 'skill_create',
        projectId: projectId ?? null,
        origin: 'reflect',
        sessionId,
        confidence: Math.min(0.8, cfg.skills.autoCreate.minConfidence),
        evidence: [{ quote: sample, count: Number(signal.count) }],
        payload: {
          name: draft.name,
          description: draft.description,
          whenToUse: draft.whenToUse,
          content: draft.content,
          changeReason: draft.mode === 'aux' ? 'repeated demand (aux)' : 'repeated demand',
        },
      },
      deps,
    );
    if (created.ok) {
      proposals.push(created.proposal.id);
      if (signal.id) consumeSignal(db, signal.id, created.proposal.id);
    }
  }

  // Mine verified error -> recovery trajectories into actionable pitfall memories,
  // and repeated/positively-rated multi-step tool trajectories into skill drafts.
  // Collect trace IDs across both miners before marking distilled so a trace can
  // inform both a recovery pitfall and a workflow skill in the same reflection pass.
  const toDistill = new Set();
  const recoveryPitfalls = projectId ? mineRecoveryPitfalls(db, { projectId, minCount: 2, limit: 4 }) : [];
  for (const rec of recoveryPitfalls) {
    if (hasOpenProposal(db, 'memory_write', rec.title)) continue;
    const created = createProposal(
      db,
      cfg,
      {
        kind: 'memory_write',
        projectId,
        origin: 'reflect',
        sessionId,
        confidence: rec.positiveCount > 0 ? 0.8 : 0.72,
        evidence: [{ quote: rec.body, count: rec.count, positive: rec.positiveCount }],
        payload: {
          kind: 'pitfall',
          title: rec.title,
          body: rec.body,
          tags: `pitfall recovery ${rec.failedTool} ${rec.recoveryTool}`,
        },
      },
      deps,
    );
    if (created.ok) {
      proposals.push(created.proposal.id);
      for (const tid of rec.traceIds) toDistill.add(tid);
    }
  }

  const trajPatterns = mineTrajectoryPatterns(db, {
    projectId: projectId ?? null,
    minRepeat: Math.max(2, cfg.skills.autoCreate.minRepeat - 1),
    limit: 4,
  });
  const distilledPatternSigs = new Set();
  for (const pattern of trajPatterns) {
    const auxDraft = overrides?.trajectorySkills?.get(pattern.toolSig) ?? null;
    const draft = skillDraft(pattern.samplePrompt, auxDraft, pattern.steps, { count: pattern.count, toolSig: pattern.toolSig });
    if (!draft.hasRealSteps) continue;
    const existing = getSkill(db, draft.name);
    if (existing && existing.status !== 'tombstone') continue;
    if (hasOpenProposal(db, 'skill_create', draft.name)) continue;
    if (findSimilarSkill(db, draft.content, { projectId })) {
      distilledPatternSigs.add(pattern.toolSig);
      continue;
    }
    const created = createProposal(
      db,
      cfg,
      {
        kind: 'skill_create',
        projectId: projectId ?? null,
        origin: 'reflect',
        sessionId,
        confidence: Math.min(0.9, cfg.skills.autoCreate.minConfidence + pattern.positiveCount * 0.1),
        evidence: [{ quote: pattern.samplePrompt, toolSig: pattern.toolSig, count: pattern.count, positive: pattern.positiveCount }],
        payload: {
          name: draft.name,
          description: draft.description,
          whenToUse: draft.whenToUse,
          content: draft.content,
          changeReason: draft.mode === 'aux' ? 'trajectory pattern (aux)' : 'trajectory pattern',
        },
      },
      deps,
    );
    if (created.ok) {
      proposals.push(created.proposal.id);
      distilledPatternSigs.add(pattern.toolSig);
      for (const tid of pattern.traceIds) toDistill.add(tid);
    }
  }
  if (toDistill.size > 0) markTracesDistilled(db, [...toDistill], now);

  db.run(
    'UPDATE reflect_log SET reflected_turns = ?, last_reflected_at = ?, project_id = COALESCE(?, project_id) WHERE session_id = ?',
    targetTurns,
    now,
    projectId,
    sessionId,
  );

  return {
    ok: true,
    skipped: false,
    sessionId,
    turns: targetTurns,
    proposals,
    signals: {
      errors: errors.length,
      preferences: preferences.length,
      demands: demands.length,
      recoveries: recoveryPitfalls.length,
      trajectories: distilledPatternSigs.size,
    },
  };
}

/**
 * Reflect one session with optional auxModel synthesis for pitfall summaries and
 * skill drafts. Falls back cleanly to deterministic templates when aux is
 * unavailable, rate-limited, or returns unparsable output.
 */
const AUX_TIMEOUT_MS = 20_000;
/** Aux model is an enhancement, never a dependency: throw/timeout -> null. */
async function auxCall(fn, arg) {
  try {
    return await Promise.race([
      Promise.resolve().then(() => fn(arg)),
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), AUX_TIMEOUT_MS);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } catch {
    return null;
  }
}

export async function reflectSessionWithAux({ db, cfg, tokenizer, aux = null, now = Date.now() }, { sessionId, turns, invalidate = null } = {}) {
  const log = db.get('SELECT * FROM reflect_log WHERE session_id = ?', sessionId);
  if (!log) return { ok: true, skipped: true, reason: 'unknown-session' };
  const targetTurns = Number(turns ?? log.turns);
  if (targetTurns <= Number(log.reflected_turns)) {
    return { ok: true, skipped: true, reason: 'already-reflected', turns: Number(log.reflected_turns) };
  }
  const overrides = { pitfalls: new Map(), skills: new Map(), trajectorySkills: new Map() };
  if (aux?.available) {
    const projectId = log.project_id ?? null;
    if (projectId && typeof aux.summarizePitfall === 'function') {
      const errors = hotSignals(db, { projectId, kind: 'error', minCount: 3, limit: 10 });
      for (const signal of errors) {
        const sample = String(signal.sample ?? signal.norm_key);
        const res = await auxCall(aux.summarizePitfall, { sample, count: Number(signal.count) });
        if (res?.ok && res.pitfall) overrides.pitfalls.set(signal.norm_key, res.pitfall);
      }
    }
    if (typeof aux.draftSkill === 'function') {
      const demands = hotSignals(db, {
        projectId: projectId ?? undefined,
        kind: 'demand',
        minCount: cfg.skills.autoCreate.minRepeat,
        limit: 10,
      });
      for (const signal of demands) {
        const sample = String(signal.sample ?? signal.norm_key);
        const res = await auxCall(aux.draftSkill, { sample, count: Number(signal.count) });
        if (res?.ok && res.draft) overrides.skills.set(signal.norm_key, res.draft);
      }
      const patterns = mineTrajectoryPatterns(db, {
        projectId: projectId ?? null,
        minRepeat: Math.max(2, cfg.skills.autoCreate.minRepeat - 1),
        limit: 4,
      });
      for (const pattern of patterns) {
        const res = await auxCall(aux.draftSkill, {
          sample: pattern.samplePrompt,
          count: pattern.count,
          steps: pattern.steps,
          toolSig: pattern.toolSig,
          feedbackNotes: pattern.feedbackNotes,
        });
        if (res?.ok && res.draft) overrides.trajectorySkills.set(pattern.toolSig, res.draft);
      }
    }
  }
  return reflectSession({ db, cfg, tokenizer, now }, { sessionId, turns, invalidate, overrides });
}

const extractNumbers = (text) => new Set((String(text ?? '').match(/\b\d+(?:\.\d+)*\b/g) ?? []));

/** Deduplicate near-identical memories into merge proposals and link numeric contradictions. */
export function proposeMerges({ db, cfg, tokenizer, now = Date.now() }, { projectId }) {
  const rows = listMemories(db, projectId, { limit: 60 });
  const merges = [];
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      const left = rows[i];
      const right = rows[j];
      const score = similarity(tokenizer, `${left.title} ${left.body}`, `${right.title} ${right.body}`);
      if (score < cfg.memory.mergeSimilarity) {
        if (left.kind === right.kind && similarity(tokenizer, left.title, right.title) >= 0.25) {
          const leftNums = extractNumbers(`${left.title} ${left.body}`);
          const rightNums = extractNumbers(`${right.title} ${right.body}`);
          if (leftNums.size > 0 && rightNums.size > 0) {
            const diff = [...leftNums].some((n) => !rightNums.has(n)) || [...rightNums].some((n) => !leftNums.has(n));
            if (diff) markConflict(db, left.id, right.id, { actor: 'patrol', now, projectId: left.project_id });
          }
        }
        continue;
      }
      const primary = Number(left.heat) >= Number(right.heat) ? left : right;
      const secondary = primary === left ? right : left;
      if (hasOpenProposal(db, 'memory_merge', primary.id)) continue;
      const created = createProposal(
        db,
        cfg,
        {
          kind: 'memory_merge',
          projectId,
          origin: 'patrol',
          confidence: Number(score.toFixed(3)),
          evidence: [{ quote: `${left.title} ≈ ${right.title}`, similarity: Number(score.toFixed(3)) }],
          payload: {
            ids: [primary.id, secondary.id],
            title: primary.title,
            body: primary.body,
            tags: primary.tags,
          },
        },
        { tokenizer },
      );
      if (created.ok) merges.push({ proposalId: created.proposal.id, ids: [primary.id, secondary.id], score });
      if (merges.length >= 5) return merges;
    }
  }
  return merges;
}

/**
 * Volatile-memory reviews: backfill tags onto legacy rows first, then ask
 * the user to re-verify each tagged memory whose review deadline passed.
 * Approving a memory_review proposal means "still valid" (it renews the
 * clock); the proposal itself never edits content.
 */
export function proposeVolatileReviews({ db, cfg, now = Date.now() }, { projectId = null, limit = 10 } = {}) {
  if (cfg.volatility?.enabled === false) return [];
  backfillVolatileTags(db, cfg, { now, projectId, limit });
  const proposals = [];
  for (const row of dueVolatileMemories(db, { now, projectId })) {
    if (proposals.length >= limit) break;
    // Only pending/approved block a fresh review — an applied review from a
    // previous cycle must not suppress the next cycle's proposal.
    const open = db.get(
      `SELECT id FROM proposal WHERE kind = 'memory_review' AND status IN ('pending','approved') AND payload_json LIKE ? LIMIT 1`,
      `%${row.id}%`,
    );
    if (open) continue;
    const vol = readVolatility(row);
    const created = createProposal(
      db,
      cfg,
      {
        kind: 'memory_review',
        projectId: projectId ?? row.project_id ?? null,
        origin: 'patrol',
        confidence: 0.7,
        evidence: [{ quote: row.title, reasons: vol?.reasons ?? [] }],
        payload: { id: row.id, title: row.title, tier: vol?.tier ?? null, reasons: vol?.reasons ?? [] },
        now,
      },
      {},
    );
    if (created.ok) proposals.push({ proposalId: created.proposal.id, memory: row.id, tier: vol?.tier ?? null });
  }
  return proposals;
}

/** Turn skill-health findings into review proposals (never silent rewrites). */
export function proposeSkillReviews({ db, cfg, now = Date.now() }, { projectId = null, skipSkills = new Set() } = {}) {
  const findings = auditSkills(db, cfg, { projectId, now });
  const proposals = [];
  // skills.maxActive: when the live catalog is over the cap, the longest-unused
  // skills beyond the cap are proposed for stale so the deposit pipeline cannot
  // accumulate unbounded noise. Pinned skills are never touched.
  const maxActive = Math.trunc(Number(cfg.skills?.maxActive) || 200);
  if (maxActive > 0) {
    const live = db.all(
      `SELECT * FROM skill
        WHERE status IN ('active','stale')
          AND (project_id IS NULL OR project_id = ?)
          AND pinned = 0
        ORDER BY last_used_at IS NULL ASC, last_used_at DESC, updated_at DESC`,
      projectId ?? '',
    );
    for (const row of live.slice(maxActive)) {
      if (skipSkills.has(row.name)) continue;
      if (hasOpenProposal(db, 'skill_review', row.name)) continue;
      const created = createProposal(
        db,
        cfg,
        {
          kind: 'skill_review',
          projectId,
          origin: 'patrol',
          confidence: 0.55,
          evidence: [{ quote: `over-capacity:${live.length}>${maxActive}`, skill: row.name }],
          payload: {
            name: row.name,
            reasons: ['over-capacity'],
            score: 45,
            status: 'stale',
            note: 'flagged by skill audit (over capacity)',
          },
        },
        {},
      );
      if (created.ok) proposals.push({ proposalId: created.proposal.id, skill: row.name, reasons: ['over-capacity'] });
    }
  }
  for (const finding of findings) {
    if (finding.pinned) continue; // pinned skills are never proposed for retire/watch
    if (skipSkills.has(finding.skill)) continue; // an update draft already covers this skill
    if (hasOpenProposal(db, 'skill_review', finding.skill)) continue;
    // Retirement grading: a retire signal (low success, or unused past the
    // archive threshold) only archives when the health score is also low;
    // everything else is demoted to stale (watch) first.
    const retireSignal = finding.reasons.some(
      (reason) => reason.startsWith('low-success') || reason.startsWith('unused-for-long'),
    );
    const status = retireSignal && finding.score <= 50 ? 'archived' : 'stale';
    const created = createProposal(
      db,
      cfg,
      {
        kind: 'skill_review',
        projectId,
        origin: 'patrol',
        confidence: 0.6,
        evidence: [{ quote: finding.reasons.join(', '), skill: finding.skill }],
        payload: {
          name: finding.skill,
          reasons: finding.reasons,
          score: finding.score,
          status,
          note: 'flagged by skill audit',
        },
      },
      {},
    );
    if (created.ok) proposals.push({ proposalId: created.proposal.id, skill: finding.skill, reasons: finding.reasons });
  }
  return proposals;
}

/**
 * Task handlers for the scheduler. Each returns {ok} or a degradation that the
 * scheduler turns into a backoff, so a rate-limited provider suspends work
 * instead of blocking.
 */
export function createHandlers({ db, cfg, tokenizer, clock = () => Date.now(), aux = null, reflectFn = null, backfillSession = null, env = process.env, home = undefined, dataDir = null }) {
  return {
    async reflect_session(task, context) {
      const now = context?.now ?? clock();
      if (typeof backfillSession === 'function' && task.target) {
        try {
          await backfillSession(task.target, task.project_id ?? null);
        } catch {
          /* best-effort backfill from DSH sessionQuery */
        }
      }
      if (reflectFn) {
        const outcome = reflectFn({ db, cfg, tokenizer, now }, { sessionId: task.target, turns: task.payload?.turns });
        return { ok: true, result: outcome };
      }
      const outcome = aux?.available
        ? await reflectSessionWithAux({ db, cfg, tokenizer, aux, now }, { sessionId: task.target, turns: task.payload?.turns })
        : reflectSession({ db, cfg, tokenizer, now }, { sessionId: task.target, turns: task.payload?.turns });
      return { ok: true, result: outcome };
    },
    async skill_candidate(task, context) {
      const now = context?.now ?? clock();
      const sample = String(task.payload?.sample ?? task.target ?? '');
      const auxRes = aux?.available && typeof aux.draftSkill === 'function'
        ? await auxCall(aux.draftSkill, { sample, count: task.payload?.count ?? null })
        : null;
      const draft = skillDraft(sample, auxRes?.ok ? auxRes.draft : null);
      if (!draft.hasRealSteps) {
        if (task.payload?.signalId) consumeSignal(db, task.payload.signalId, FILTERED_CONSUMED_BY);
        return { ok: true, result: { skipped: 'no-real-steps' } };
      }
      const existing = getSkill(db, draft.name);
      if (existing && existing.status !== 'tombstone') {
        if (task.payload?.signalId) consumeSignal(db, task.payload.signalId, `existing:${existing.id}`);
        return { ok: true, result: { skipped: 'skill-exists', name: existing.name } };
      }
      if (hasOpenProposal(db, 'skill_create', draft.name)) {
        return { ok: true, result: { skipped: 'open-proposal' } };
      }
      if (findSimilarSkill(db, draft.content, { projectId: task.project_id ?? null })) {
        if (task.payload?.signalId) consumeSignal(db, task.payload.signalId, DEDUPE_CONSUMED_BY);
        return { ok: true, result: { skipped: 'duplicate-content' } };
      }
      const created = createProposal(
        db,
        cfg,
        {
          kind: 'skill_create',
          projectId: task.project_id ?? null,
          origin: 'scheduler',
          confidence: cfg.skills.autoCreate.minConfidence,
          evidence: [{ quote: sample, count: task.payload?.count ?? null }],
          payload: {
            name: draft.name,
            description: draft.description,
            whenToUse: draft.whenToUse,
            content: draft.content,
            changeReason: draft.mode === 'aux' ? 'repeated demand (scheduler, aux)' : 'repeated demand (scheduler)',
          },
        },
        { tokenizer },
      );
      if (!created.ok) return { ok: false, degraded: 'failed', error: new Error('guard refused skill draft') };
      if (task.payload?.signalId) consumeSignal(db, task.payload.signalId, created.proposal.id);
      return { ok: true, result: { proposalId: created.proposal.id } };
    },
    async memory_maintenance(task, context) {
      const now = context?.now ?? clock();
      const projectId = task.project_id ?? task.target;
      const lifecycle = lifecyclePass(db, cfg, { projectId, now });
      const merges = cfg.patrol.dedupe ? proposeMerges({ db, cfg, tokenizer, now }, { projectId }) : [];
      const volatileReviews = cfg.volatility?.enabled === false ? [] : proposeVolatileReviews({ db, cfg, now }, { projectId });
      const pruned = pruneLedger(db, cfg, { now });
      return { ok: true, result: { lifecycle, merges: merges.length, volatileReviews: volatileReviews.length, prunedLedgerRows: pruned } };
    },
    async skill_audit(task, context) {
      const now = context?.now ?? clock();
      if (!cfg.patrol.skillAudit) return { ok: true, result: { reviews: 0, updates: 0, nativeReviews: 0, findings: [] } };
      // Update drafts first: a skill with a repair proposal is not also
      // proposed for retire/watch in the same pass.
      const updates = proposeSkillUpdates({ db, cfg, now }, {});
      const reviews = proposeSkillReviews({ db, cfg, now }, { skipSkills: new Set(updates.map((entry) => entry.skill)) });
      const nativeReviews = cfg.nativeSkills?.enabled === false
        ? []
        : proposeNativeSkillReviews({ db, cfg, now, env, home, dataDir });
      return {
        ok: true,
        result: {
          reviews: reviews.length,
          updates: updates.length,
          nativeReviews: nativeReviews.length,
          findings: [...reviews, ...updates, ...nativeReviews],
        },
      };
    },
  };
}

/** Persist a reflection digest per session for the audit trail. */
export function recordReflectionRun(db, { sessionId, proposals, degraded, now = Date.now() }) {
  const id = newId('rfl', now);
  db.run(
    `INSERT INTO patrol_run(id, started_at, finished_at, scope, actions, proposals, status, summary_json)
     VALUES (?,?,?,?,?,?,?,?)`,
    id,
    now,
    now,
    'reflect',
    Array.isArray(proposals) ? proposals.length : 0,
    Array.isArray(proposals) ? proposals.length : 0,
    degraded ? 'failed' : 'done',
    JSON.stringify({ sessionId, degraded: degraded ?? null }),
  );
  return id;
}
