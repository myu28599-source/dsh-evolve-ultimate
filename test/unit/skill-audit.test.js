import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeDb, makeConfig } from '../helpers.js';
import { auditSkills, saveSkill } from '../../src/skills.js';
import { auditNativeSkills } from '../../src/skill-audit.js';
import { assertRetirable, listQuarantined, quarantineNativeSkill, restoreNativeSkill } from '../../src/native-retire.js';
import { pendingDigest } from '../../src/reminders.js';
import { approveProposal, createProposal, rollbackProposal } from '../../src/proposal.js';

const DAY = 86_400_000;
const NOW = 1_700_000_000_000;

function nativeRoot(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-audit-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return tmp;
}

function writeNativeSkill(tmp, dirName, body, { mtime = null } = {}) {
  const dir = path.join(tmp, 'skills', dirName);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, body);
  if (mtime) fs.utimesSync(file, new Date(mtime), new Date(mtime));
  return file;
}

const skillMd = (name, extra = '') => `---\nname: ${name}\ndescription: demo\nversion: 1.0.0\nwhenToUse: When the demo scenario happens in a project\n---\n# ${name}\n${extra}`;

test('skill-audit: self findings carry a health score and duplicate-of pairs', () => {
  const db = makeDb();
  const cfg = makeConfig();
  const shared = ['step one', 'step two', 'step three', 'step four', 'step five'].join('\n');
  saveSkill(db, cfg, { name: 'dup-a', description: 'a', whenToUse: 'when a happens in the project', content: shared, actor: 'user', now: 1 });
  saveSkill(db, cfg, { name: 'dup-b', description: 'b', whenToUse: 'when b happens in the project', content: shared, actor: 'user', now: 2 });
  const findings = auditSkills(db, cfg, { now: 10 });
  const dup = findings.find((finding) => finding.skill === 'dup-b');
  assert.ok(dup, 'the later skill is flagged');
  assert.ok(dup.reasons.includes('duplicate-of:dup-a'));
  assert.equal(dup.score, 80);
  assert.ok(!findings.some((finding) => finding.skill === 'dup-a'), 'pair is only reported once');
  db.close();
});

test('skill-audit: native stale-content fires for an old, unchanged skill', (t) => {
  const tmp = nativeRoot(t);
  writeNativeSkill(tmp, 'old-skill', skillMd('old-skill'), { mtime: NOW - 200 * DAY });
  const db = makeDb();
  const cfg = makeConfig();
  const findings = auditNativeSkills({ db, env: { DSH_HOME: tmp }, home: tmp, cfg, now: NOW });
  assert.equal(findings.length, 1);
  assert.ok(findings[0].reasons.includes('stale-content'));
  assert.ok(findings[0].score < 100);
  db.close();
});

test('skill-audit: native changed-since-last-audit fires after the file changes', (t) => {
  const tmp = nativeRoot(t);
  const file = writeNativeSkill(tmp, 'changing-skill', skillMd('changing-skill', 'v1 body'));
  const db = makeDb();
  const cfg = makeConfig();
  const env = { DSH_HOME: tmp };
  const first = auditNativeSkills({ db, env, home: tmp, cfg, now: NOW });
  assert.ok(!first[0].reasons.includes('changed-since-last-audit'));
  fs.writeFileSync(file, skillMd('changing-skill', 'v2 body changed'));
  const second = auditNativeSkills({ db, env, home: tmp, cfg, now: NOW + 1000 });
  assert.ok(second[0].reasons.includes('changed-since-last-audit'));
  assert.equal(second[0].recommendation, 'update');
  db.close();
});

test('skill-audit: native import-diverged fires when the imported copy differs', (t) => {
  const tmp = nativeRoot(t);
  writeNativeSkill(tmp, 'demo-native', skillMd('demo-native', 'official body'));
  const db = makeDb();
  const cfg = makeConfig();
  saveSkill(db, cfg, {
    name: 'demo-native',
    description: 'demo',
    whenToUse: 'When the demo scenario happens in a project',
    content: '# demo-native\nlocally edited body',
    actor: 'user',
    now: 1,
  });
  const findings = auditNativeSkills({ db, env: { DSH_HOME: tmp }, home: tmp, cfg, now: NOW });
  assert.ok(findings[0].reasons.includes('import-diverged'));
  db.close();
});

test('native-retire: quarantine moves the directory and restore puts it back', (t) => {
  const tmp = nativeRoot(t);
  const dataDir = path.join(tmp, 'data');
  const file = writeNativeSkill(tmp, 'demo-native', skillMd('demo-native'));
  const item = { name: 'demo-native', dirName: 'demo-native', origin: 'dsh-home', sourcePath: file, content: skillMd('demo-native') };
  const quarantined = quarantineNativeSkill({ dataDir, item, env: { DSH_HOME: tmp }, home: tmp, cfg: makeConfig(), now: NOW, proposalId: 'prp_x' });
  assert.equal(fs.existsSync(path.dirname(file)), false, 'original directory is gone');
  assert.ok(fs.existsSync(path.join(quarantined.quarantinePath, 'manifest.json')));
  const listed = listQuarantined({ dataDir });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'demo-native');
  assert.equal(listed[0].proposalId, 'prp_x');
  const restored = restoreNativeSkill({ dataDir, name: 'demo-native', now: NOW + 1 });
  assert.equal(restored.ok, true);
  assert.ok(fs.existsSync(file), 'skill file is back at the original path');
  assert.equal(listQuarantined({ dataDir }).length, 0);
});

test('native-retire: restore refuses to overwrite a resurrected skill', (t) => {
  const tmp = nativeRoot(t);
  const dataDir = path.join(tmp, 'data');
  const file = writeNativeSkill(tmp, 'demo-native', skillMd('demo-native'));
  const item = { name: 'demo-native', dirName: 'demo-native', origin: 'dsh-home', sourcePath: file, content: skillMd('demo-native') };
  quarantineNativeSkill({ dataDir, item, env: { DSH_HOME: tmp }, home: tmp, cfg: makeConfig(), now: NOW });
  // DSH "reinstalls" the skill while it sits in quarantine.
  writeNativeSkill(tmp, 'demo-native', skillMd('demo-native', 'fresh copy'));
  const restored = restoreNativeSkill({ dataDir, name: 'demo-native', now: NOW + 1 });
  assert.equal(restored.ok, false);
  assert.equal(restored.conflict, 'resurrected-conflict');
  assert.match(fs.readFileSync(file, 'utf8'), /fresh copy/);
});

test('native-retire: paths outside the allowlisted roots are refused', (t) => {
  const tmp = nativeRoot(t);
  const outside = path.join(tmp, 'elsewhere', 'rogue');
  fs.mkdirSync(outside, { recursive: true });
  const file = path.join(outside, 'SKILL.md');
  fs.writeFileSync(file, skillMd('rogue'));
  assert.throws(
    () => assertRetirable({ name: 'rogue', dirName: 'rogue', sourcePath: file }, { env: { DSH_HOME: tmp }, home: tmp, cfg: makeConfig() }),
    /not inside an allowlisted native skill root/,
  );
  assert.throws(
    () => assertRetirable({ name: 'x', dirName: '.hidden', sourcePath: file }, { env: { DSH_HOME: tmp }, home: tmp, cfg: makeConfig() }),
    /unsafe directory name/,
  );
});

test('reminders: digest counts totals, overdue and escalation', () => {
  const db = makeDb();
  const cfg = makeConfig();
  const old = createProposal(db, cfg, { kind: 'memory_archive', origin: 'test', payload: { id: 'mem_old', reason: 'stale' }, now: NOW - 8 * DAY }, {});
  assert.equal(old.ok, true);
  const fresh = createProposal(db, cfg, { kind: 'skill_review', origin: 'test', payload: { name: 'some-skill', reasons: ['unused-for-long'], status: 'stale' }, now: NOW - 3600_000 }, {});
  assert.equal(fresh.ok, true);
  const digest = pendingDigest(db, { now: NOW, staleAfterHours: 48, escalateAfterDays: 7 });
  assert.equal(digest.total, 2);
  assert.equal(digest.byKind.memory_archive, 1);
  assert.equal(digest.byKind.skill_review, 1);
  assert.equal(digest.overdueCount, 1);
  assert.equal(digest.escalated, true);
  assert.equal(digest.items.length, 2);
  assert.equal(digest.items[0].kind, 'skill_review', 'queue ordering is risk-first (medium before low)');
  assert.ok(digest.items.some((item) => item.kind === 'memory_archive' && item.ageMs >= 8 * DAY));
  db.close();
});

test('proposal: native_skill_retire quarantines on approve and restores on rollback', (t) => {
  const tmp = nativeRoot(t);
  const dataDir = path.join(tmp, 'data');
  const file = writeNativeSkill(tmp, 'demo-native', skillMd('demo-native'));
  const db = makeDb();
  const cfg = makeConfig({ nativeSkills: { paths: [path.join(tmp, 'skills')] } });
  // Roots derive from env at apply time (process env), so point the extra
  // root check at the tmp tree by using DSH_HOME for this process-level call:
  const created = createProposal(
    db,
    cfg,
    {
      kind: 'native_skill_retire',
      origin: 'test',
      payload: { name: 'demo-native', dirName: 'demo-native', origin: 'extra', sourcePath: file },
      now: NOW,
    },
    {},
  );
  assert.equal(created.ok, true);
  assert.equal(created.path, 'ask');
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmp;
  try {
    const approved = approveProposal(db, cfg, created.proposal.id, { actor: 'user', now: NOW + 1 }, { dataDir });
    assert.ok(approved.applied.quarantinePath);
    assert.equal(fs.existsSync(path.dirname(file)), false);
    const rolled = rollbackProposal(db, cfg, created.proposal.id, { actor: 'user', now: NOW + 2, dataDir });
    assert.ok(rolled.report.reverted.some((entry) => entry.includes('restored')));
    assert.ok(fs.existsSync(file));
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
  db.close();
});

test('proposal: native_skill_review records state on apply and clears it on rollback', () => {
  const db = makeDb();
  const cfg = makeConfig();
  const created = createProposal(
    db,
    cfg,
    {
      kind: 'native_skill_review',
      origin: 'patrol',
      payload: { name: 'demo-native', sourcePath: '/x/demo-native/SKILL.md', reasons: ['stale-content'], score: 60, recommendation: 'watch' },
      now: NOW,
    },
    {},
  );
  assert.equal(created.ok, true);
  approveProposal(db, cfg, created.proposal.id, { actor: 'user', now: NOW + 1 }, {});
  const state = db.get('SELECT v FROM kv WHERE k = ?', 'native-review:demo-native');
  assert.ok(state);
  assert.equal(JSON.parse(state.v).recommendation, 'watch');
  rollbackProposal(db, cfg, created.proposal.id, { actor: 'user', now: NOW + 2 });
  assert.equal(db.get('SELECT v FROM kv WHERE k = ?', 'native-review:demo-native'), undefined);
  db.close();
});
