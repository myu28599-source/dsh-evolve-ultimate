import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeDb, makeTokenizer, makeConfig, ROOT, OTHER_ROOT } from '../helpers.js';
import { ensureProject, getMemory, listMemories, remember, updateMemory } from '../../src/memory.js';
import { recall } from '../../src/recall.js';
import { saveSkill, getSkill } from '../../src/skills.js';
import {
  applyPlan,
  canonical,
  exportSnapshot,
  planMerge,
  pruneSnapshots,
  readSnapshot,
  resolveConflict,
  rollbackFromSnapshot,
  rowHash,
  syncOnce,
  syncStatus,
  MEMORY_FIELDS,
} from '../../src/sync.js';

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'evolve-sync-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};

const device = ({ root = ROOT } = {}) => {
  const db = makeDb();
  const tokenizer = makeTokenizer();
  const cfg = makeConfig({ sync: { enabled: true, backend: 'dir', path: '' } });
  const project = ensureProject(db, root, { now: 1_000 });
  return { db, tokenizer, cfg, project };
};

test('sync: export writes canonical jsonl files plus a manifest', () => {
  const { dir, cleanup } = tmp();
  try {
    const { db, tokenizer, cfg, project } = device();
    remember(db, tokenizer, cfg, { projectId: project.id, title: '端口 8188', body: '本地服务', now: 2_000 });
    const exported = exportSnapshot({ db, dir: join(dir, 'remote'), now: 5_000 });
    assert.equal(exported.counts.memories, 1);
    assert.equal(exported.counts.projects, 1);
    assert.ok(existsSync(join(dir, 'remote', 'manifest.json')));
    const lines = readFileSync(join(dir, 'remote', 'memories.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).title, '端口 8188');
    const snapshot = readSnapshot(join(dir, 'remote'));
    assert.equal(snapshot.manifest.counts.memories, 1);
    db.close();
  } finally {
    cleanup();
  }
});

test('sync: canonical json is key-order independent', () => {
  assert.equal(canonical({ b: 1, a: 2 }), canonical({ a: 2, b: 1 }));
  assert.notEqual(canonical({ a: 1 }), canonical({ a: 2 }));
});

test('sync: planning distinguishes insert, same, remote-wins and conflict', () => {
  const { db, tokenizer, cfg, project } = device();
  const created = remember(db, tokenizer, cfg, { projectId: project.id, title: '端口', body: 'body v1', now: 2_000 });
  const local = getMemory(db, created.memory.id);
  const remote = { ...local, body: 'body v2', version: 2, updated_at: 3_000 };
  const conflictRemote = { ...local, body: 'body v2', version: 1, updated_at: 3_000 };

  const planInsert = planMerge({ db, cfg, remote: { projects: [], memories: [{ ...remote, id: 'mem_new' }], skills: [] } });
  assert.equal(planInsert.memories[0].action, 'insert');

  const planSame = planMerge({ db, cfg, remote: { projects: [], memories: [local], skills: [] } });
  assert.equal(planSame.same, 1);

  const planRemote = planMerge({ db, cfg, remote: { projects: [], memories: [remote], skills: [] } });
  assert.equal(planRemote.memories[0].action, 'update');

  const planConflict = planMerge({ db, cfg, remote: { projects: [], memories: [conflictRemote], skills: [] } });
  assert.equal(planConflict.conflicts.length, 1);
  assert.equal(planConflict.conflicts[0].reason, 'version-tie');
  db.close();
});

test('sync: first-writer policy compares timestamps instead of versions', () => {
  const { db, tokenizer, cfg, project } = device();
  const created = remember(db, tokenizer, cfg, { projectId: project.id, title: '顺序', body: 'v1', now: 2_000 });
  const local = getMemory(db, created.memory.id);
  const earlierRemote = { ...local, body: 'earlier', version: 9, updated_at: 1_500 };
  const laterRemote = { ...local, body: 'later', version: 9, updated_at: 9_000 };
  const policy = makeConfig({ sync: { enabled: true, conflictPolicy: 'first-writer' } });
  assert.equal(planMerge({ db, cfg: policy, remote: { projects: [], memories: [earlierRemote], skills: [] } }).memories[0].action, 'update');
  assert.equal(planMerge({ db, cfg: policy, remote: { projects: [], memories: [laterRemote], skills: [] } }).keptLocal.length, 1);
  db.close();
});

test('sync: applying a plan writes rows, revisions and reindexes memory', () => {
  const { db, tokenizer, cfg, project } = device();
  const other = device({ root: OTHER_ROOT });
  const created = remember(other.db, other.tokenizer, other.cfg, {
    projectId: other.project.id,
    title: '远端记忆 中文标题',
    body: '跨设备同步的内容',
    now: 2_000,
  });
  const snapshot = {
    projects: other.db.all('SELECT * FROM project'),
    memories: other.db.all('SELECT * FROM memory'),
    memoryRev: other.db.all('SELECT * FROM memory_rev'),
    skills: [],
    skillVersions: [],
  };
  const plan = planMerge({ db, cfg, remote: snapshot });
  plan.remoteRevs = snapshot.memoryRev;
  plan.remoteSkillVersions = [];
  const summary = applyPlan({ db, plan, tokenizer, cfg, now: 5_000 });
  assert.equal(summary.projects, 1);
  assert.equal(summary.memories, 1);
  assert.equal(summary.versions, 1);
  assert.ok(getMemory(db, created.memory.id));
  const hit = recall(db, tokenizer, cfg, { projectId: other.project.id, query: '远端记忆' });
  assert.equal(hit.candidates.length, 1, 'imported memory must be searchable');
  db.close();
  other.db.close();
});

test('sync: a push/pull round trip moves memories and skills between devices', () => {
  const { dir, cleanup } = tmp();
  try {
    const a = device();
    const b = device();
    const remote = join(dir, 'remote');

    remember(a.db, a.tokenizer, a.cfg, { projectId: a.project.id, title: '部署端口固定 8188', body: '启动前先探测端口', now: 2_000 });
    saveSkill(a.db, a.cfg, { name: 'shared-skill', description: 'd', content: '# from A', projectId: null, actor: 'user', now: 2_000 });
    const pushed = syncOnce({ db: a.db, cfg: a.cfg, tokenizer: a.tokenizer, dir, now: 3_000, direction: 'push' });
    assert.equal(pushed.ok, true);
    assert.equal(pushed.exported.counts.memories, 1);

    const pulled = syncOnce({ db: b.db, cfg: b.cfg, tokenizer: b.tokenizer, dir, now: 4_000, direction: 'pull' });
    assert.equal(pulled.imported.memories, 1);
    assert.equal(pulled.imported.skills, 1);
    assert.equal(listMemories(b.db, b.project.id).length, 1);
    assert.ok(getSkill(b.db, 'shared-skill'));
    assert.ok(existsSync(remote));
    assert.ok(pulled.snapshot, 'a pre-pull snapshot is recorded');

    // B adds its own memory, pushes, then A pulls and sees both.
    remember(b.db, b.tokenizer, b.cfg, { projectId: b.project.id, title: '构建缓存要清空再装', body: 'pnpm store prune 之后重装', now: 5_000 });
    assert.equal(listMemories(b.db, b.project.id).length, 2);
    syncOnce({ db: b.db, cfg: b.cfg, tokenizer: b.tokenizer, dir, now: 6_000, direction: 'both' });
    syncOnce({ db: a.db, cfg: a.cfg, tokenizer: a.tokenizer, dir, now: 7_000, direction: 'pull' });
    assert.equal(listMemories(a.db, a.project.id).length, 2);
    a.db.close();
    b.db.close();
  } finally {
    cleanup();
  }
});

test('sync: divergent edits become a conflict row and resolve explicitly', () => {
  const { dir, cleanup } = tmp();
  try {
    const a = device();
    const b = device();
    const created = remember(a.db, a.tokenizer, a.cfg, { projectId: a.project.id, title: '共享记忆', body: 'base', now: 2_000 });
    syncOnce({ db: a.db, cfg: a.cfg, tokenizer: a.tokenizer, dir, now: 3_000, direction: 'push' });
    syncOnce({ db: b.db, cfg: b.cfg, tokenizer: b.tokenizer, dir, now: 4_000, direction: 'pull' });

    // Both devices edit the same row to the same version with different bodies.
    updateMemory(a.db, a.tokenizer, a.cfg, { id: created.memory.id, body: 'A-side edit', now: 5_000 });
    updateMemory(b.db, b.tokenizer, b.cfg, { id: created.memory.id, body: 'B-side edit', now: 5_100 });

    const pushed = syncOnce({ db: b.db, cfg: b.cfg, tokenizer: b.tokenizer, dir, now: 6_000, direction: 'push' });
    assert.equal(pushed.ok, true);
    const pulled = syncOnce({ db: a.db, cfg: a.cfg, tokenizer: a.tokenizer, dir, now: 7_000, direction: 'pull' });
    assert.equal(pulled.imported.conflicts, 1);
    assert.equal(getMemory(a.db, created.memory.id).body, 'A-side edit', 'local is not overwritten');
    const status = syncStatus(a.db, a.cfg);
    assert.equal(status.openConflicts, 1);

    const resolved = resolveConflict({ db: a.db, cfg: a.cfg, tokenizer: a.tokenizer, id: status.conflicts[0].id, take: 'remote', now: 8_000 });
    assert.equal(resolved.conflict.status, 'resolved-remote');
    assert.equal(getMemory(a.db, created.memory.id).body, 'B-side edit');
    a.db.close();
    b.db.close();
  } finally {
    cleanup();
  }
});

test('sync: rollback restores the pre-pull snapshot', () => {
  const { dir, cleanup } = tmp();
  try {
    const a = device();
    const b = device();
    const created = remember(a.db, a.tokenizer, a.cfg, { projectId: a.project.id, title: '快照测试', body: 'before pull', now: 2_000 });
    const pulled = syncOnce({ db: a.db, cfg: a.cfg, tokenizer: a.tokenizer, dir, now: 3_000, direction: 'pull' });
    const snapshotDir = pulled.snapshot;

    updateMemory(a.db, a.tokenizer, a.cfg, { id: created.memory.id, body: 'after pull', now: 4_000 });
    assert.equal(getMemory(a.db, created.memory.id).body, 'after pull');

    const restored = rollbackFromSnapshot({ db: a.db, cfg: a.cfg, tokenizer: a.tokenizer, snapshotDir, now: 5_000 });
    assert.ok(restored.memories >= 1);
    assert.equal(getMemory(a.db, created.memory.id).body, 'before pull');
    a.db.close();
    b.db.close();
  } finally {
    cleanup();
  }
});

test('sync: retention keeps only the newest snapshots', () => {
  const { dir, cleanup } = tmp();
  try {
    const { db, cfg } = device();
    for (let i = 0; i < 5; i += 1) exportSnapshot({ db, dir: join(dir, 'snapshots', `local-${i}`), now: i });
    const removed = pruneSnapshots(dir, 2);
    assert.equal(removed, 3);
    assert.equal(readdirSync(join(dir, 'snapshots')).length, 2);
    db.close();
  } finally {
    cleanup();
  }
});

test('sync: disabled sync is a clean no-op', () => {
  const { db, tokenizer } = device();
  const cfg = makeConfig({ sync: { enabled: false } });
  const result = syncOnce({ db, cfg, tokenizer, dir: 'C:\\nope', now: 1, direction: 'both' });
  assert.equal(result.ok, false);
  assert.equal(result.skipped, 'sync-disabled');
  const status = syncStatus(db, cfg);
  assert.equal(status.enabled, false);
  db.close();
});

test('sync: row hashes ignore volatile columns outside the field list', () => {
  const base = { id: 'mem_x', title: 't', body: 'b', version: 1, hits: 5, heat: 0.4 };
  const other = { ...base, hits: 99, heat: 0.9 };
  assert.equal(rowHash(base, MEMORY_FIELDS), rowHash(other, MEMORY_FIELDS));
  assert.notEqual(rowHash(base, MEMORY_FIELDS), rowHash({ ...base, body: 'c' }, MEMORY_FIELDS));
});
