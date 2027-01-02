/**
 * Skill layer: durable skill rows, immutable versions, pointer-based rollback,
 * pin protection and the provider payloads the Harness skill catalog consumes.
 *
 * Skills live in SQLite and are served through a `skills` provider, so nothing
 * has to be written into a read-only plugin directory to mount them.
 */
import { newId } from './ids.js';
import { sha1 } from './text.js';

const NAME_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
export const SKILL_NAME_RE = NAME_RE;
const INVOCATION_DEFAULT = { modelInvocable: true, userInvocable: true };

export function validateSkillName(name) {
  if (!NAME_RE.test(String(name ?? ''))) {
    throw new Error(`evolve: invalid skill name "${name}" (kebab-case, 2..63 chars)`);
  }
  return String(name);
}

const parseInvocation = (json) => {
  try {
    const parsed = JSON.parse(json);
    return {
      modelInvocable: parsed?.modelInvocable !== false,
      userInvocable: parsed?.userInvocable !== false,
    };
  } catch {
    return { ...INVOCATION_DEFAULT };
  }
};

export function getSkill(db, nameOrId) {
  return (
    db.get('SELECT * FROM skill WHERE name = ?', nameOrId) ??
    db.get('SELECT * FROM skill WHERE id = ?', nameOrId) ??
    null
  );
}

export function currentVersion(db, skill) {
  if (!skill) return null;
  return db.get('SELECT * FROM skill_version WHERE skill_id = ? AND version = ?', skill.id, skill.current_version);
}

export function listSkills(db, projectId, { status = ['active', 'stale'], limit = 200 } = {}) {
  const placeholders = status.map(() => '?').join(',');
  const scope = projectId ? 'AND (project_id IS NULL OR project_id = ?)' : '';
  const args = [...status];
  if (projectId) args.push(projectId);
  args.push(limit);
  return db.all(
    `SELECT * FROM skill
      WHERE status IN (${placeholders}) ${scope}
      ORDER BY pinned DESC, last_used_at DESC, name ASC
      LIMIT ?`,
    ...args,
  );
}

/**
 * Create a skill or append a new version to an existing one.
 * Returns { action: 'created'|'updated', skill, version }.
 */
export function saveSkill(db, cfg, input) {
  const name = validateSkillName(input.name);
  const now = input.now ?? Date.now();
  const content = String(input.content ?? '').trim();
  if (!content) throw new Error('evolve: skill content is required');
  const maxContentChars = Math.trunc(Number(cfg?.skills?.maxContentChars) || 60000);
  if (content.length > maxContentChars) throw new Error(`evolve: skill content exceeds ${maxContentChars} characters`);
  const description = String(input.description ?? '').trim() || content.split('\n')[0].slice(0, 160);
  const whenToUse = input.whenToUse != null ? String(input.whenToUse).trim() : null;
  const actor = String(input.actor ?? 'model');
  const invocation = input.invocation ?? INVOCATION_DEFAULT;
  const hash = sha1(content);

  const existing = getSkill(db, name);
  if (existing && existing.status === 'tombstone') {
    throw new Error(`evolve: skill "${name}" was deleted; restore it explicitly instead of recreating`);
  }
  if (existing && cfg.skills.pinProtection && existing.pinned && input.actor === 'model') {
    throw new Error(`evolve: skill "${name}" is pinned; unpin it before changing it`);
  }

  if (!existing) {
    const id = newId('skl', now);
    db.tx((h) => {
      h.run(
        `INSERT INTO skill(id, name, project_id, description, when_to_use, status, pinned, current_version,
                           invocation_json, source, confidence, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id,
        name,
        input.projectId ?? null,
        description,
        whenToUse,
        'active',
        input.pinned ? 1 : 0,
        1,
        JSON.stringify(invocation),
        String(input.source ?? 'model:tool:evolve_skill_save'),
        Number(input.confidence ?? 0.6),
        now,
        now,
      );
      h.run(
        `INSERT INTO skill_version(skill_id, version, content, frontmatter_json, hash, change_reason,
                                   proposal_id, created_at, created_by)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        id,
        1,
        content,
        JSON.stringify(input.frontmatter ?? {}),
        hash,
        input.changeReason ?? 'create',
        input.proposalId ?? null,
        now,
        actor,
      );
    });
    return { action: 'created', skill: getSkill(db, name), version: 1 };
  }

  const version = Number(existing.current_version) + 1;
  db.tx((h) => {
    h.run(
      `UPDATE skill
          SET description = ?, when_to_use = ?, current_version = ?, status = 'active',
              invocation_json = ?, updated_at = ?, confidence = ?
        WHERE id = ?`,
      description,
      whenToUse ?? existing.when_to_use,
      version,
      JSON.stringify(invocation),
      now,
      Math.max(Number(existing.confidence) || 0, Number(input.confidence ?? 0.6)),
      existing.id,
    );
    h.run(
      `INSERT INTO skill_version(skill_id, version, content, frontmatter_json, hash, change_reason,
                                 proposal_id, created_at, created_by)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      existing.id,
      version,
      content,
      JSON.stringify(input.frontmatter ?? {}),
      hash,
      input.changeReason ?? 'update',
      input.proposalId ?? null,
      now,
      actor,
    );
  });
  return { action: 'updated', skill: getSkill(db, name), version };
}

/** Move the version pointer; versions themselves are immutable. */
export function rollbackSkill(db, { name, version, actor = 'user', now = Date.now() } = {}) {
  const skill = getSkill(db, name);
  if (!skill) throw new Error(`evolve: skill "${name}" not found`);
  const target = Number(version ?? skill.current_version - 1);
  const row = db.get('SELECT * FROM skill_version WHERE skill_id = ? AND version = ?', skill.id, target);
  if (!row) throw new Error(`evolve: skill "${name}" has no version ${target}`);
  const previous = Number(skill.current_version);
  db.run(
    'UPDATE skill SET current_version = ?, updated_at = ?, status = \'active\' WHERE id = ?',
    target,
    now,
    skill.id,
  );
  return { skill: getSkill(db, name), from: previous, to: target, hash: row.hash, actor };
}

export function setSkillStatus(db, name, status, { now = Date.now(), reason = null } = {}) {
  const skill = getSkill(db, name);
  if (!skill) throw new Error(`evolve: skill "${name}" not found`);
  if (!['active', 'stale', 'archived', 'tombstone'].includes(status)) {
    throw new Error(`evolve: unknown skill status ${status}`);
  }
  db.run(
    'UPDATE skill SET status = ?, updated_at = ?, deleted_at = ? WHERE id = ?',
    status,
    now,
    status === 'tombstone' ? now : null,
    skill.id,
  );
  return getSkill(db, name);
}

export function pinSkill(db, name, pinned, { now = Date.now() } = {}) {
  const skill = getSkill(db, name);
  if (!skill) throw new Error(`evolve: skill "${name}" not found`);
  db.run('UPDATE skill SET pinned = ?, updated_at = ? WHERE id = ?', pinned ? 1 : 0, now, skill.id);
  return getSkill(db, name);
}

export function recordSkillCall(db, name, outcome, { sessionId = null, note = null, now = Date.now() } = {}) {
  const skill = getSkill(db, name);
  if (!skill) return null;
  const ok = outcome === 'success';
  db.tx((h) => {
    h.run(
      'UPDATE skill SET calls = calls + 1, successes = successes + ?, failures = failures + ?, last_used_at = ? WHERE id = ?',
      ok ? 1 : 0,
      ok ? 0 : 1,
      now,
      skill.id,
    );
    h.run(
      'INSERT INTO skill_call(skill_id, at, session_id, outcome, note) VALUES (?,?,?,?,?)',
      skill.id,
      now,
      sessionId,
      outcome,
      note,
    );
  });
  return getSkill(db, name);
}

/** Provider candidate shape consumed by the Harness skill catalog. */
export function toCandidate(row, rank) {
  return {
    name: row.name,
    description: row.description,
    whenToUse: row.when_to_use ?? undefined,
    invocation: parseInvocation(row.invocation_json),
    source: row.project_id ? 'project-agents' : 'runtime',
    provider: row.provider ?? 'evolve-ultimate',
    rank,
    locator: { skillId: row.id, version: row.current_version },
  };
}

export function toDefinition(db, row, providerName = 'evolve-ultimate') {
  const version = currentVersion(db, row);
  return {
    name: row.name,
    description: row.description,
    whenToUse: row.when_to_use ?? undefined,
    invocation: parseInvocation(row.invocation_json),
    source: row.project_id ? 'project-agents' : 'runtime',
    provider: providerName,
    content: version?.content ?? '',
    metadata: {
      evolve: {
        skillId: row.id,
        version: row.current_version,
        contentHash: version?.hash ?? null,
        calls: Number(row.calls),
        successes: Number(row.successes),
        failures: Number(row.failures),
        pinned: Boolean(row.pinned),
      },
    },
  };
}

/** Per-signal score deductions for the unified skill audit (100 = healthy). */
export const SKILL_AUDIT_PENALTIES = [
  [/^low-success/, 35],
  [/^unused-for-long/, 25],
  [/^redundant-steps/, 20],
  [/^duplicate-of:/, 20],
  [/^narrow-or-missing-when-to-use/, 15],
];

/** Score a list of audit reasons: 100 minus the penalty of each signal. */
export function scoreReasons(reasons, penalties = SKILL_AUDIT_PENALTIES) {
  let score = 100;
  for (const reason of reasons ?? []) {
    const hit = penalties.find(([re]) => re.test(reason));
    if (hit) score -= hit[1];
  }
  return Math.max(0, Math.min(100, score));
}

const lineSetOf = (content) =>
  new Set(
    String(content ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  );

/** Jaccard similarity of two line sets (0 when either side is too small). */
export function lineJaccard(a, b) {
  if (!a || !b || a.size < 3 || b.size < 3) return 0;
  let shared = 0;
  for (const line of a) if (b.has(line)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/**
 * Whether an existing live skill already carries near-identical content.
 * Used to stop the deposit pipeline from stacking a second copy of a skill
 * that differs only in name or phrasing.
 */
export function findSimilarSkill(db, content, { projectId = null, threshold = 0.7 } = {}) {
  const lines = lineSetOf(content);
  if (lines.size < 3) return null;
  const rows = listSkills(db, projectId, { limit: 200 });
  for (const row of rows) {
    const version = currentVersion(db, row);
    if (lineJaccard(lines, lineSetOf(version?.content ?? '')) >= threshold) return row;
  }
  return null;
}

/**
 * Static health checks (no model call): redundant steps, over-narrow
 * applicability, poor success rate, long disuse and cross-skill content
 * overlap. Every finding carries a 0-100 health score. Patrol turns
 * findings into proposals.
 */
export function auditSkills(db, cfg, { projectId = null, now = Date.now(), minCalls = 3 } = {}) {
  const scope = projectId ? 'AND (project_id IS NULL OR project_id = ?)' : '';
  const args = [];
  if (projectId) args.push(projectId);
  const rows = db.all(
    `SELECT * FROM skill
      WHERE status IN ('active','stale') ${scope}
      LIMIT 500`,
    ...args,
  );
  const entries = rows.map((row) => {
    const version = currentVersion(db, row);
    const content = version?.content ?? '';
    return { row, content, lines: lineSetOf(content) };
  });
  // Cross-skill overlap: flag each near-identical pair once, on the skill
  // that sorts later by name so the report is deterministic.
  const duplicateOf = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const sim = lineJaccard(entries[i].lines, entries[j].lines);
      if (sim < 0.7) continue;
      const [first, second] = [entries[i].row.name, entries[j].row.name].sort();
      const target = second === entries[i].row.name ? entries[i] : entries[j];
      if (!duplicateOf.has(target.row.id)) duplicateOf.set(target.row.id, first);
    }
  }
  const findings = [];
  for (const { row, content } of entries) {
    const lines = content.split('\n').map((line) => line.trim()).filter(Boolean);
    const duplicates = lines.length - new Set(lines).size;
    const calls = Number(row.calls) || 0;
    const failures = Number(row.failures) || 0;
    const reasons = [];
    if (duplicates >= 3) reasons.push(`redundant-steps:${duplicates}`);
    if (calls >= minCalls && failures / calls >= 0.5) reasons.push(`low-success:${failures}/${calls}`);
    if (!row.when_to_use || row.when_to_use.trim().length < 8) reasons.push('narrow-or-missing-when-to-use');
    if (row.status === 'active' && row.last_used_at && now - Number(row.last_used_at) > cfg.memory.archiveAfterDays * 86_400_000) {
      reasons.push('unused-for-long');
    }
    if (duplicateOf.has(row.id)) reasons.push(`duplicate-of:${duplicateOf.get(row.id)}`);
    if (reasons.length > 0) {
      findings.push({
        skill: row.name,
        skillId: row.id,
        version: row.current_version,
        reasons,
        score: scoreReasons(reasons),
        pinned: Boolean(row.pinned),
        calls,
        contentLength: content.length,
      });
    }
  }
  return findings;
}

export function skillStats(db, projectId = null) {
  const where = projectId ? 'WHERE project_id = ? OR project_id IS NULL' : '';
  const args = projectId ? [projectId] : [];  const byStatus = db.all(`SELECT status, COUNT(*) AS n FROM skill ${where} GROUP BY status`, ...args);
  const versions = db.get('SELECT COUNT(*) AS n FROM skill_version');
  return {
    byStatus: Object.fromEntries(byStatus.map((row) => [row.status, Number(row.n)])),
    versions: Number(versions?.n ?? 0),
  };
}
