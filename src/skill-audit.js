/**
 * Unified skill audit, native half.
 *
 * Self-deposited skills are audited in skills.js (`auditSkills`); this module
 * covers the DSH-installed (native) skills that live outside the plugin's
 * database, plus the deterministic repair drafts for self skills. Native
 * findings use the same {name, score, reasons} shape so the panel, the
 * patrol proposals and the dock digest can treat both sources alike.
 *
 * Each native skill's content hash is snapshotted in the kv table
 * (`native-audit:<name>`), which is what makes "changed since last audit"
 * and "unchanged for a very long time" detectable at all.
 */
import os from 'node:os';
import { scanNativeSkills } from './native-skills.js';
import { listQuarantined } from './native-retire.js';
import { auditSkills, currentVersion, getSkill, scoreReasons } from './skills.js';
import { createProposal } from './proposal.js';
import { sha1 } from './text.js';

export const NATIVE_AUDIT_PENALTIES = [
  [/^stale-content/, 25],
  [/^import-diverged/, 20],
  [/^resurrected/, 20],
  [/^missing-version/, 15],
  [/^missing-when-to-use/, 15],
  [/^changed-since-last-audit/, 10],
];

const kvGetJson = (db, key) => {
  try {
    const raw = db?.get('SELECT v FROM kv WHERE k = ?', key)?.v;
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const kvSetJson = (db, key, value, now) => {
  if (!db) return;
  db.run(
    'INSERT INTO kv(k, v, updated_at) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at',
    key,
    JSON.stringify(value),
    now,
  );
};

/** Read the review state recorded by an applied native_skill_review. */
export function nativeReviewState(db, name) {
  return kvGetJson(db, `native-review:${name}`);
}

export function setNativeReviewState(db, name, state, now = Date.now()) {
  if (state == null) {
    db?.run('DELETE FROM kv WHERE k = ?', `native-review:${name}`);
    return;
  }
  kvSetJson(db, `native-review:${name}`, state, now);
}

function hasOpenProposal(db, kind, needle) {
  return Boolean(
    db.get(
      `SELECT id FROM proposal
        WHERE kind = ? AND status IN ('pending','approved') AND payload_json LIKE ?
        LIMIT 1`,
      kind,
      `%"${String(needle).replace(/[%_\\]/g, '\\$&')}"%`,
    ),
  );
}

/**
 * Audit every DSH native skill. Returns one entry per skill (healthy ones
 * included, score 100 / reasons []), each with a retire/update/watch
 * recommendation. Snapshots are updated as a side effect when `db` is given.
 */
export function auditNativeSkills({ db = null, env = process.env, home = os.homedir(), cfg = {}, now = Date.now(), dataDir = null } = {}) {
  if (cfg.nativeSkills?.enabled === false) return [];
  const staleMs = Math.max(1, Number(cfg.skillAudit?.nativeStaleDays ?? 180)) * 86_400_000;
  const { skills } = scanNativeSkills({ env, home, cfg, now });
  const quarantined = dataDir ? listQuarantined({ dataDir }) : [];
  const quarantinedNames = new Set(quarantined.map((entry) => entry.name));
  const findings = [];
  for (const item of skills) {
    const hash = sha1(String(item.content ?? ''));
    const key = `native-audit:${item.name}`;
    const prev = db ? kvGetJson(db, key) : null;
    const reasons = [];
    if (!item.version) reasons.push('missing-version');
    if (!item.whenToUse || item.whenToUse.trim().length < 8) reasons.push('missing-when-to-use');
    if (prev && prev.hash !== hash) reasons.push('changed-since-last-audit');
    if (now - Number(item.modifiedAt ?? now) > staleMs && (!prev || prev.hash === hash)) {
      reasons.push('stale-content');
    }
    if (db) {
      const imported = getSkill(db, item.name);
      const importedVersion = currentVersion(db, imported);
      if (importedVersion && sha1(String(importedVersion.content).trim()) !== sha1(String(item.content ?? '').trim())) {
        reasons.push('import-diverged');
      }
    }
    if (quarantinedNames.has(item.name)) reasons.push('resurrected');
    if (db) {
      kvSetJson(
        db,
        key,
        {
          hash,
          firstSeenAt: prev?.firstSeenAt ?? now,
          lastChangedAt: prev && prev.hash === hash ? (prev.lastChangedAt ?? prev.firstSeenAt ?? now) : now,
          sourcePath: item.sourcePath,
        },
        now,
      );
    }
    const score = scoreReasons(reasons, NATIVE_AUDIT_PENALTIES);
    findings.push({
      name: item.name,
      dirName: item.dirName,
      origin: item.origin,
      sourcePath: item.sourcePath,
      version: item.version,
      modifiedAt: item.modifiedAt,
      hash,
      reasons,
      score,
      quarantined: false,
      recommendation: recommendationFor({ reasons, score }),
    });
  }
  return findings;
}

/** Map one native finding to the least drastic sufficient action. */
export function recommendationFor({ reasons = [], score = 100 } = {}) {
  if (reasons.includes('resurrected') || (reasons.includes('stale-content') && score < 50)) return 'retire';
  if (reasons.includes('import-diverged') || reasons.includes('changed-since-last-audit')) return 'update';
  return 'watch';
}

/** Turn native findings into native_skill_review proposals (never file writes). */
export function proposeNativeSkillReviews({ db, cfg, now = Date.now(), env = process.env, home = os.homedir(), dataDir = null } = {}) {
  const findings = auditNativeSkills({ db, env, home, cfg, now, dataDir });
  const proposals = [];
  for (const finding of findings) {
    if (finding.reasons.length === 0) continue;
    if (hasOpenProposal(db, 'native_skill_review', finding.name)) continue;
    const created = createProposal(
      db,
      cfg,
      {
        kind: 'native_skill_review',
        origin: 'patrol',
        confidence: 0.6,
        evidence: [{ quote: finding.reasons.join(', '), skill: finding.name }],
        payload: {
          name: finding.name,
          sourcePath: finding.sourcePath,
          dirName: finding.dirName,
          reasons: finding.reasons,
          score: finding.score,
          recommendation: finding.recommendation,
        },
        now,
      },
      {},
    );
    if (created.ok) proposals.push({ proposalId: created.proposal.id, skill: finding.name, reasons: finding.reasons });
  }
  return proposals;
}

/**
 * Deterministic repair draft for a self skill: drop duplicated lines and
 * backfill a usable whenToUse from the description. No model call, so the
 * draft is exactly reviewable in the proposal.
 */
export function reviseSkillContent(content) {
  const seen = new Set();
  const kept = [];
  for (const line of String(content ?? '').split('\n')) {
    const key = line.trim();
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    kept.push(line);
  }
  return kept.join('\n').trim();
}

export function buildSkillUpdateDraft(db, finding) {
  const skill = getSkill(db, finding.skill);
  if (!skill || skill.pinned) return null;
  const version = currentVersion(db, skill);
  const content = reviseSkillContent(version?.content ?? '');
  if (!content) return null;
  const whenToUse =
    skill.when_to_use && skill.when_to_use.trim().length >= 8
      ? skill.when_to_use
      : `Use when the task matches this skill: ${skill.description}`;
  return {
    name: skill.name,
    description: skill.description,
    whenToUse,
    content,
    changeReason: `skill audit cleanup (${finding.reasons.join(', ')})`,
  };
}

/**
 * Skills that are still called but whose content is broken (redundant steps
 * or a near-duplicate of another skill) get a skill_update proposal with the
 * deterministic draft above, instead of a retire/watch review.
 */
export function proposeSkillUpdates({ db, cfg, now = Date.now() }, { projectId = null } = {}) {
  const findings = auditSkills(db, cfg, { projectId, now });
  const proposals = [];
  for (const finding of findings) {
    const fixable = finding.reasons.some((reason) => reason.startsWith('redundant-steps') || reason.startsWith('duplicate-of:'));
    if (!fixable || !(finding.calls > 0) || finding.pinned) continue;
    if (hasOpenProposal(db, 'skill_update', finding.skill)) continue;
    const draft = buildSkillUpdateDraft(db, finding);
    if (!draft) continue;
    const created = createProposal(
      db,
      cfg,
      {
        kind: 'skill_update',
        projectId,
        origin: 'patrol',
        confidence: 0.6,
        evidence: [{ quote: finding.reasons.join(', '), skill: finding.skill }],
        payload: draft,
        now,
      },
      {},
    );
    if (created.ok) proposals.push({ proposalId: created.proposal.id, skill: finding.skill, reasons: finding.reasons });
  }
  return proposals;
}
