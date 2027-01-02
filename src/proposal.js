/**
 * Proposal gate: every mutation the model asks for becomes a row, is risk
 * graded, and is applied inside one transaction with an audit trail. Rollback
 * is a first-class operation, not a manual repair.
 */
import { newId } from './ids.js';
import { sha1 } from './text.js';
import { scanPayload } from './guard.js';
import {
  getMemory,
  markConflict,
  purgeMemory,
  remember,
  restoreRevision,
  setMemoryStatus,
  updateMemory,
} from './memory.js';
import { getSkill, pinSkill, rollbackSkill, saveSkill, setSkillStatus } from './skills.js';
import { quarantineNativeSkill, restoreNativeSkill } from './native-retire.js';
import { readVolatility, tierDays, writeVolatilityMeta } from './volatility.js';

export const RISK = {
  memory_write: 'low',
  memory_review: 'low',
  memory_archive: 'low',
  memory_update: 'medium',
  memory_merge: 'medium',
  skill_create: 'medium',
  skill_update: 'high',
  skill_rewrite: 'high',
  skill_delete: 'high',
  skill_review: 'medium',
  native_skill_review: 'medium',
  native_skill_retire: 'high',
  physical_delete: 'high',
};

const RISK_RANK = Object.freeze({ low: 0, medium: 1, high: 2 });
const APPROVAL_MODES = new Set(['tiered', 'all', 'none']);
/** 枚举校验+归一 risk：仅接受 low|medium|high（trim+lowercase），非法回退 RISK[kind]??'high'；且不得低于 kind 固有风险。 */
export function normalizeRisk(risk, kind) {
  const raw = typeof risk === 'string' ? risk.trim().toLowerCase() : '';
  const parsed = Object.prototype.hasOwnProperty.call(RISK_RANK, raw) ? raw : null;
  const baseRaw = RISK[kind] ?? 'high';
  const base = Object.prototype.hasOwnProperty.call(RISK_RANK, baseRaw) ? baseRaw : 'high';
  const candidate = parsed ?? base;
  return RISK_RANK[candidate] >= RISK_RANK[base] ? candidate : base;
}

/** kv-backed review state for native skills (kept in sync with skill-audit.js). */
const nativeReviewKey = (name) => `native-review:${name}`;
function readNativeReview(db, name) {
  try {
    const raw = db.get('SELECT v FROM kv WHERE k = ?', nativeReviewKey(name))?.v;
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
function writeNativeReview(db, name, state, now) {
  if (state == null) {
    db.run('DELETE FROM kv WHERE k = ?', nativeReviewKey(name));
    return;
  }
  db.run(
    'INSERT INTO kv(k, v, updated_at) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at',
    nativeReviewKey(name),
    JSON.stringify(state),
    now,
  );
}

/** Append one audit row. Never updated, never deleted by the engine. */
export function audit(db, entry) {
  const now = entry.at ?? Date.now();
  db.run(
    `INSERT INTO audit(at, actor, action, target_kind, target_id, project_id, session_id, seq,
                       before_hash, after_hash, decision, note, meta_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    now,
    String(entry.actor ?? 'system'),
    String(entry.action),
    entry.targetKind ?? null,
    entry.targetId ?? null,
    entry.projectId ?? null,
    entry.sessionId ?? null,
    entry.seq ?? null,
    entry.beforeHash ?? null,
    entry.afterHash ?? null,
    entry.decision ?? null,
    entry.note ?? null,
    JSON.stringify(entry.meta ?? {}),
  );
}

/** How a graded proposal is handled under the configured approval mode. */
export function approvalPath(cfg, risk) {
  const approval = cfg && typeof cfg.approval === 'object' && cfg.approval ? cfg.approval : {};
  const rawMode = typeof approval.mode === 'string' ? approval.mode.trim().toLowerCase() : '';
  const mode = APPROVAL_MODES.has(rawMode) ? rawMode : 'tiered';
  const graded = Object.prototype.hasOwnProperty.call(RISK_RANK, risk) ? risk : 'high';
  if (graded === 'high') return 'ask';
  if (mode === 'all') return 'ask';
  if (graded === 'low') return approval.lowRiskAuto === true || mode === 'none' ? 'auto' : 'ask';
  return approval.mediumRequiresConfirm === false ? 'auto' : 'ask';
}

/**
 * Create a proposal. Returns {ok:false} when the guard refuses it; otherwise
 * {proposal, path} where path is 'auto' or 'ask'. Auto applications happen
 * immediately so a low-risk write is one tool call, not two.
 */
export function createProposal(db, cfg, input, deps = {}) {
  const now = input.now ?? Date.now();
  const kind = String(input.kind ?? '');
  const payload = input.payload ?? {};
  const scan = scanPayload(kind, payload, cfg);
  if (!scan.ok) {
    audit(db, {
      at: now,
      actor: input.origin ?? 'model',
      action: 'proposal.blocked',
      targetKind: kind,
      projectId: input.projectId ?? null,
      sessionId: input.sessionId ?? null,
      decision: 'blocked',
      note: scan.hits.map((hit) => hit.id).join(','),
    });
    return { ok: false, blocked: true, reasons: scan.hits };
  }

  const risk = normalizeRisk(input.risk, kind);
  let path = approvalPath(cfg, risk);
  // skills.autoCreate.requireApproval is a deliberate conservative override:
  // even when the approval mode would auto-apply a medium-risk proposal, an
  // auto-deposited skill must wait for a human confirmation by default.
  if (kind === 'skill_create' && cfg?.skills?.autoCreate?.requireApproval === true) {
    path = 'ask';
  }
  const id = newId('prp', now);
  const status = path === 'auto' ? 'approved' : 'pending';

  db.run(
    `INSERT INTO proposal(id, kind, risk, status, project_id, target_kind, target_id, payload_json,
                          evidence_json, confidence, origin, origin_session, origin_seq, created_at,
                          expires_at, decided_by, decided_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id,
    kind,
    risk,
    status,
    input.projectId ?? null,
    input.targetKind ?? (kind.includes('skill') ? 'skill' : 'memory'),
    input.targetId ?? null,
    JSON.stringify(payload),
    JSON.stringify(input.evidence ?? []),
    Number(input.confidence ?? 0.5),
    String(input.origin ?? 'model_tool'),
    input.sessionId ?? null,
    input.seq ?? null,
    now,
    input.expiresAt ?? null,
    path === 'auto' ? 'auto' : null,
    path === 'auto' ? now : null,
  );

  let proposal = db.get('SELECT * FROM proposal WHERE id = ?', id);
  if (path === 'auto') {
    const applied = applyProposal(db, cfg, proposal.id, { ...deps, actor: 'auto', now });
    proposal = applied.proposal;
    return { ok: true, path, proposal, applied };
  }
  return { ok: true, path, proposal };
}

export function getProposal(db, id) {
  return db.get('SELECT * FROM proposal WHERE id = ?', id);
}

export function listProposals(db, { status = ['pending'], limit = 20, projectId = null } = {}) {
  const placeholders = status.map(() => '?').join(',');
  const args = [...status];
  let sql = `SELECT * FROM proposal WHERE status IN (${placeholders})`;
  if (projectId) {
    sql += ' AND (project_id = ? OR project_id IS NULL)';
    args.push(projectId);
  }
  sql += ' ORDER BY CASE risk WHEN \'high\' THEN 0 WHEN \'medium\' THEN 1 ELSE 2 END, created_at ASC LIMIT ?';
  args.push(limit);
  return db.all(sql, ...args);
}

/** Compact numbered queue for the keyboard-friendly review surface. */
export function numberedQueue(db, options = {}) {
  const rows = listProposals(db, options);
  return rows.map((row, index) => ({
    index: index + 1,
    id: row.id,
    kind: row.kind,
    risk: row.risk,
    summary: summarize(row),
    confidence: Number(row.confidence),
    ageMinutes: Math.max(0, Math.round((Date.now() - Number(row.created_at)) / 60_000)),
  }));
}

function safeJson(text, fallback = {}) {
  try {
    const parsed = JSON.parse(text ?? '');
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function summarize(row) {  let payload = {};
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    payload = {};
  }
  if (row.kind === 'memory_review') {
    return `复核易过期记忆「${payload.title ?? payload.id ?? ''}」（${payload.tier ?? 'volatile'}，已到期）`;
  }
  if (payload.title) return `${row.kind}: ${payload.title}`;
  if (payload.name) return `${row.kind}: ${payload.name}`;
  if (payload.id) return `${row.kind}: ${payload.id}`;
  return row.kind;
}

export function approveProposal(db, cfg, id, { actor = 'user', note = null, now = Date.now() } = {}, deps = {}) {
  const proposal = getProposal(db, id);
  if (!proposal) throw new Error(`evolve: proposal ${id} not found`);
  if (proposal.status !== 'pending') throw new Error(`evolve: proposal ${id} is ${proposal.status}`);
  db.run('UPDATE proposal SET status = \'approved\', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?', actor, now, note, id);
  try {
    return applyProposal(db, cfg, id, { ...deps, actor, note, now });
  } catch (error) {
    // A refused application (pin protection, missing target, …) returns the
    // proposal to the queue instead of leaving it stuck in `approved`.
    db.run('UPDATE proposal SET status = \'pending\', decision_note = ? WHERE id = ?', String(error?.message ?? error), id);
    audit(db, {
      at: now,
      actor,
      action: 'proposal.apply-failed',
      targetKind: proposal.kind,
      targetId: id,
      projectId: proposal.project_id,
      decision: 'refused',
      note: String(error?.message ?? error),
    });
    throw error;
  }
}

export function rejectProposal(db, id, { actor = 'user', note = null, now = Date.now() } = {}) {
  const proposal = getProposal(db, id);
  if (!proposal) throw new Error(`evolve: proposal ${id} not found`);
  if (proposal.status !== 'pending') throw new Error(`evolve: proposal ${id} is ${proposal.status}`);
  db.run('UPDATE proposal SET status = \'rejected\', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?', actor, now, note, id);
  audit(db, {
    at: now,
    actor,
    action: 'proposal.rejected',
    targetKind: proposal.kind,
    targetId: id,
    projectId: proposal.project_id,
    decision: 'rejected',
    note,
  });
  return getProposal(db, id);
}

/** Apply one proposal inside a transaction; the result is stored for rollback. */
export function applyProposal(db, cfg, id, deps = {}) {
  const proposal = getProposal(db, id);
  if (!proposal) throw new Error(`evolve: proposal ${id} not found`);
  if (proposal.status === 'applied') return { proposal, applied: JSON.parse(proposal.payload_json)._applied ?? null };
  if (proposal.status !== 'approved') throw new Error(`evolve: proposal ${id} is ${proposal.status}, not approved`);

  const payload = JSON.parse(proposal.payload_json);
  const evidence = (() => {
    try {
      const parsed = JSON.parse(proposal.evidence_json ?? '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  })();
  const now = deps.now ?? Date.now();
  const actor = deps.actor ?? 'user';
  const tokenizer = deps.tokenizer;
  const result = { kind: proposal.kind, at: now, by: actor };

  db.tx(() => {
    switch (proposal.kind) {
      case 'memory_write': {
        const written = remember(db, tokenizer, cfg, {
          projectId: proposal.project_id,
          kind: payload.kind ?? 'fact',
          title: payload.title,
          body: payload.body,
          tags: payload.tags,
          source: `proposal:${proposal.id}`,
          sessionId: proposal.origin_session,
          evidence: evidence[0]?.quote ?? evidence[0]?.text ?? null,
          confidence: payload.confidence ?? proposal.confidence,
          now,
        });
        // `remember()` reports `duplicate` / `near-duplicate` when the store
        // already holds this fact. That is a successful no-op, not a refusal:
        // the write goal ("this memory exists") is already satisfied, so the
        // proposal applies against the existing row. Throwing here used to
        // leave the proposal stuck in `approved` (its INSERT is committed
        // before the transaction) and fail the whole reflection task.
        result.memoryId = written.memory.id;
        result.created = written.action === 'created';
        if (written.action !== 'created') {
          result.deduped = written.action;
          if (written.similarity != null) result.similarity = Number(written.similarity.toFixed(3));
        }
        break;
      }
      case 'memory_review': {
        // Approving a volatile-memory review means "still valid": renew the
        // review clock and stamp the verification. Content and status are
        // deliberately untouched; rejecting the proposal is the user's
        // signal that it went stale (they archive it from the panel).
        const before = getMemory(db, payload.id, { projectId: proposal.project_id });
        if (!before) throw new Error(`evolve: memory ${payload.id} not found`);
        result.memoryId = payload.id;
        const prev = readVolatility(before);
        result.previousVolatility = prev;
        if (prev?.tier) {
          const next = {
            ...prev,
            lastVerifiedAt: now,
            reviewAfter: now + tierDays(cfg, prev.tier) * 86_400_000,
          };
          writeVolatilityMeta(db, payload.id, next);
          result.reviewAfter = next.reviewAfter;
        } else {
          result.note = 'memory is no longer tagged volatile; nothing to renew';
        }
        break;
      }
      case 'memory_update': {
        const before = getMemory(db, payload.id, { projectId: proposal.project_id });
        if (!before) throw new Error(`evolve: memory ${payload.id} not found`);
        result.previousVersion = Number(before.version);
        const after = updateMemory(db, tokenizer, cfg, {
          id: payload.id,
          projectId: proposal.project_id,
          title: payload.title,
          body: payload.body,
          tags: payload.tags,
          change: `proposal:${proposal.id}`,
          actor,
          now,
        });
        result.memoryId = after.id;
        result.revision = Number(after.version);
        break;
      }
      case 'memory_merge': {
        const ids = Array.isArray(payload.ids) ? payload.ids : [];
        if (ids.length < 2) throw new Error('evolve: merge needs at least two memories');
        const primary = getMemory(db, ids[0], { projectId: proposal.project_id });
        if (!primary) throw new Error(`evolve: memory ${ids[0]} not found`);
        result.previousVersion = Number(primary.version);
        result.archived = [];
        for (const otherId of ids.slice(1)) {
          const other = getMemory(db, otherId, { projectId: proposal.project_id });
          if (!other) continue;
          markConflict(db, primary.id, other.id, { actor: 'merge', now, projectId: proposal.project_id });
          setMemoryStatus(db, tokenizer, otherId, 'archived', { reason: `merged into ${primary.id}`, now, projectId: proposal.project_id });
          result.archived.push(otherId);
        }
        const merged = updateMemory(db, tokenizer, cfg, {
          id: primary.id,
          projectId: proposal.project_id,
          title: payload.title ?? primary.title,
          body: payload.body ?? primary.body,
          tags: payload.tags ?? primary.tags,
          change: `merge:${proposal.id}`,
          actor,
          now,
        });
        db.run('UPDATE memory SET merge_of = ? WHERE id = ?', ids.join(','), primary.id);
        result.memoryId = merged.id;
        result.revision = Number(merged.version);
        break;
      }
      case 'memory_archive': {
        const before = getMemory(db, payload.id, { projectId: proposal.project_id });
        if (!before) throw new Error(`evolve: memory ${payload.id} not found`);
        result.previousStatus = before.status;
        setMemoryStatus(db, tokenizer, payload.id, payload.status ?? 'archived', { reason: payload.reason ?? 'archived', now, projectId: proposal.project_id });
        result.memoryId = payload.id;
        break;
      }
      case 'physical_delete': {
        if (cfg.security.physicalDelete !== 'explicit') {
          throw new Error('evolve: physical delete is disabled by security.physicalDelete');
        }
        if (payload.target === 'memory') {
          const row = purgeMemory(db, payload.id, { projectId: proposal.project_id });
          if (!row) throw new Error(`evolve: memory ${payload.id} not found`);
          result.purged = { kind: 'memory', id: payload.id, title: row.title };
        } else if (payload.target === 'skill') {
          const skill = getSkill(db, payload.name ?? payload.id);
          if (!skill) throw new Error(`evolve: skill ${payload.name ?? payload.id} not found`);
          if (skill.pinned) throw new Error('evolve: pinned skills are protected from deletion');
          setSkillStatus(db, skill.name, 'tombstone', { now });
          result.purged = { kind: 'skill', name: skill.name };
        } else {
          throw new Error('evolve: physical_delete target must be memory or skill');
        }
        result.irreversible = true;
        break;
      }
      case 'skill_create':
      case 'skill_update':
      case 'skill_rewrite': {
        const skillBefore = getSkill(db, payload.name);
        if (skillBefore && proposal.kind === 'skill_create') {
          throw new Error(`evolve: skill "${payload.name}" already exists; propose an update instead`);
        }
        result.previousVersion = skillBefore ? Number(skillBefore.current_version) : null;
        const saved = saveSkill(db, cfg, {
          name: payload.name,
          description: payload.description,
          whenToUse: payload.whenToUse,
          content: payload.content,
          projectId: proposal.project_id,
          source: `proposal:${proposal.id}`,
          confidence: proposal.confidence,
          actor,
          changeReason: payload.changeReason ?? `proposal:${proposal.id}`,
          proposalId: proposal.id,
          now,
        });
        result.skill = saved.skill.name;
        result.version = saved.version;
        result.created = saved.action === 'created';
        break;
      }
      case 'skill_review': {
        const skill = getSkill(db, payload.name);
        if (!skill) throw new Error(`evolve: skill "${payload.name}" not found`);
        result.skill = skill.name;
        result.previousStatus = skill.status;
        result.previousMeta = skill.meta_json;
        const meta = safeJson(skill.meta_json);
        meta.needs_review = {
          reasons: Array.isArray(payload.reasons) ? payload.reasons : [],
          at: now,
          note: payload.note ?? null,
        };
        const nextStatus = skill.pinned && payload.status === 'archived' ? 'stale' : (payload.status ?? 'stale');
        db.run(
          'UPDATE skill SET meta_json = ?, status = ?, updated_at = ? WHERE id = ?',
          JSON.stringify(meta),
          nextStatus,
          now,
          skill.id,
        );
        break;
      }
      case 'skill_delete': {
        const skill = getSkill(db, payload.name);
        if (!skill) throw new Error(`evolve: skill "${payload.name}" not found`);
        if (skill.pinned && cfg.skills.pinProtection) throw new Error('evolve: pinned skills are protected');
        result.previousStatus = skill.status;
        setSkillStatus(db, payload.name, 'archived', { now, reason: payload.reason ?? 'deleted' });
        result.skill = skill.name;
        break;
      }
      case 'native_skill_review': {
        // Record-only: the review verdict lives in kv; no file is touched.
        result.skill = payload.name;
        result.previousReview = readNativeReview(db, payload.name);
        writeNativeReview(
          db,
          payload.name,
          {
            recommendation: payload.recommendation ?? 'watch',
            reasons: Array.isArray(payload.reasons) ? payload.reasons : [],
            score: payload.score ?? null,
            at: now,
            proposalId: proposal.id,
          },
          now,
        );
        break;
      }
      case 'native_skill_retire': {
        // Hard retirement: quarantine the whole skill directory. Without a
        // dataDir there is nowhere safe to move it, so fail loudly.
        if (!deps.dataDir) throw new Error('evolve: native_skill_retire needs deps.dataDir (quarantine location unknown)');
        const quarantined = quarantineNativeSkill({
          dataDir: deps.dataDir,
          item: {
            name: payload.name,
            dirName: payload.dirName,
            origin: payload.origin ?? null,
            sourcePath: payload.sourcePath,
          },
          cfg,
          now,
          proposalId: proposal.id,
        });
        result.skill = payload.name;
        result.quarantinePath = quarantined.quarantinePath;
        result.originalPath = quarantined.originalPath;
        result.hash = quarantined.hash;
        break;
      }
      default:
        throw new Error(`evolve: unsupported proposal kind ${proposal.kind}`);
    }

    const merged = { ...payload, _applied: result };
    db.run(
      'UPDATE proposal SET status = \'applied\', applied_at = ?, payload_json = ?, target_id = COALESCE(?, target_id) WHERE id = ?',
      now,
      JSON.stringify(merged),
      result.memoryId ?? result.skill ?? null,
      id,
    );
    audit(db, {
      at: now,
      actor,
      action: `proposal.applied:${proposal.kind}`,
      targetKind: proposal.kind,
      targetId: id,
      projectId: proposal.project_id,
      sessionId: proposal.origin_session,
      afterHash: sha1(JSON.stringify(result)),
      decision: 'applied',
      meta: result,
    });
  });

  if (deps.invalidate && (proposal.kind.startsWith('skill') || proposal.kind.startsWith('native_skill') || proposal.kind === 'physical_delete')) {
    try {
      deps.invalidate();
    } catch {
      /* cache invalidation is best effort */
    }
  }
  return { proposal: getProposal(db, id), applied: result };
}

/** Undo an applied proposal. Irreversible mutations refuse and say so. */
export function rollbackProposal(db, cfg, id, { actor = 'user', now = Date.now(), tokenizer, invalidate, dataDir = null } = {}) {
  const proposal = getProposal(db, id);
  if (!proposal) throw new Error(`evolve: proposal ${id} not found`);
  if (proposal.status !== 'applied') throw new Error(`evolve: proposal ${id} is ${proposal.status}, not applied`);
  const payload = JSON.parse(proposal.payload_json);
  const applied = payload._applied ?? {};
  if (applied.irreversible) {
    audit(db, {
      at: now,
      actor,
      action: 'proposal.rollback-refused',
      targetKind: proposal.kind,
      targetId: id,
      decision: 'refused',
      note: 'irreversible',
    });
    throw new Error('evolve: this proposal deleted data permanently and cannot be rolled back');
  }

  const report = { kind: proposal.kind, reverted: [], skipped: [] };
  db.tx(() => {
    switch (proposal.kind) {
      case 'memory_write': {
        // Only undo a row this proposal actually created. A deduped apply only
        // bumped an existing memory's confidence/heat, and tombstoning that
        // would delete the user's own memory.
        if (applied.memoryId && applied.created === true) {
          setMemoryStatus(db, tokenizer, applied.memoryId, 'tombstone', { reason: `rollback:${id}`, now, projectId: proposal.project_id });
          report.reverted.push(`memory:${applied.memoryId}:tombstone`);
        } else if (applied.memoryId) {
          report.skipped.push(`memory:${applied.memoryId}:not-created-here`);
        }
        break;
      }
      case 'memory_review': {
        if (applied.memoryId) {
          writeVolatilityMeta(db, applied.memoryId, applied.previousVolatility ?? null);
          report.reverted.push(`memory:${applied.memoryId}:volatility-restored`);
        }
        break;
      }
      case 'memory_update': {
        if (applied.memoryId && applied.previousVersion != null) {
          restoreRevision(db, tokenizer, { id: applied.memoryId, version: applied.previousVersion, now, actor, projectId: proposal.project_id });
          report.reverted.push(`memory:${applied.memoryId}@${applied.previousVersion}`);
        }
        break;
      }
      case 'memory_merge': {
        for (const otherId of applied.archived ?? []) {
          setMemoryStatus(db, tokenizer, otherId, 'active', { now, projectId: proposal.project_id });
          report.reverted.push(`memory:${otherId}:active`);
        }
        if (applied.memoryId && applied.previousVersion != null) {
          restoreRevision(db, tokenizer, { id: applied.memoryId, version: applied.previousVersion, now, actor, projectId: proposal.project_id });
          report.reverted.push(`memory:${applied.memoryId}@${applied.previousVersion}`);
        }
        break;
      }
      case 'memory_archive': {
        if (applied.memoryId) {
          setMemoryStatus(db, tokenizer, applied.memoryId, applied.previousStatus ?? 'active', { now, projectId: proposal.project_id });
          report.reverted.push(`memory:${applied.memoryId}:${applied.previousStatus ?? 'active'}`);
        }
        break;
      }
      case 'skill_create': {
        if (applied.skill) {
          // Archived, not tombstoned: rolling back a creation is a withdrawal,
          // not a user deletion, and the draft must stay revivable.
          setSkillStatus(db, applied.skill, 'archived', { now });
          report.reverted.push(`skill:${applied.skill}:archived`);
        }
        break;
      }
      case 'skill_update':
      case 'skill_rewrite': {
        if (applied.skill && applied.previousVersion != null) {
          rollbackSkill(db, { name: applied.skill, version: applied.previousVersion, actor, now });
          report.reverted.push(`skill:${applied.skill}@${applied.previousVersion}`);
        }
        break;
      }
      case 'skill_review': {
        if (applied.skill) {
          const skill = getSkill(db, applied.skill);
          if (skill) {
            db.run(
              'UPDATE skill SET meta_json = ?, status = ?, updated_at = ? WHERE id = ?',
              applied.previousMeta ?? '{}',
              applied.previousStatus ?? 'active',
              now,
              skill.id,
            );
          }
          report.reverted.push(`skill:${applied.skill}:review-cleared`);
        }
        break;
      }
      case 'skill_delete': {
        if (applied.skill) {
          setSkillStatus(db, applied.skill, 'active', { now });
          report.reverted.push(`skill:${applied.skill}:active`);
        }
        break;
      }
      case 'native_skill_review': {
        writeNativeReview(db, payload.name, applied.previousReview ?? null, now);
        report.reverted.push(`native-skill:${payload.name}:review-cleared`);
        break;
      }
      case 'native_skill_retire': {
        if (!dataDir) throw new Error('evolve: rolling back native_skill_retire needs a dataDir');
        const restored = restoreNativeSkill({ dataDir, name: applied.skill ?? payload.name, now });
        if (!restored.ok) {
          throw new Error(
            restored.conflict === 'resurrected-conflict'
              ? `evolve: resurrected-conflict: ${restored.originalPath} exists again; refusing to overwrite it`
              : `evolve: cannot restore native skill: ${restored.error ?? 'unknown'}`,
          );
        }
        report.reverted.push(`native-skill:${restored.name}:restored`);
        break;
      }
      default:
        throw new Error(`evolve: rollback not supported for ${proposal.kind}`);
    }

    db.run('UPDATE proposal SET status = \'rolled_back\' WHERE id = ?', id);
    audit(db, {
      at: now,
      actor,
      action: `proposal.rolled-back:${proposal.kind}`,
      targetKind: proposal.kind,
      targetId: id,
      projectId: proposal.project_id,
      decision: 'rolled_back',
      meta: report,
    });
  });

  if (invalidate) {
    try {
      invalidate();
    } catch {
      /* best effort */
    }
  }
  return { proposal: getProposal(db, id), report };
}

/** Pin/unpin through the gate so a pinned skill survives automation. */
export function pinThroughGate(db, name, pinned) {
  return pinSkill(db, name, pinned);
}

export function proposalStats(db) {
  const byStatus = db.all('SELECT status, COUNT(*) AS n FROM proposal GROUP BY status');
  const risk = db.all('SELECT risk, COUNT(*) AS n FROM proposal WHERE status = \'pending\' GROUP BY risk');
  return {
    byStatus: Object.fromEntries(byStatus.map((row) => [row.status, Number(row.n)])),
    pendingByRisk: Object.fromEntries(risk.map((row) => [row.risk, Number(row.n)])),
  };
}
