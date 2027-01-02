import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb, makeTokenizer, makeConfig, ROOT, OTHER_ROOT } from '../helpers.js';
import {
  ensureProject,
  remember,
  updateMemory,
  restoreRevision,
  setMemoryStatus,
  purgeMemory,
  getMemory,
  listMemories,
  lifecyclePass,
  markConflict,
  similarity,
  memoryStats,
  MEMORY_KINDS,
} from '../../src/memory.js';
import { recall, searchBm25, searchBigram, touchMemories, fuse, decayFactor } from '../../src/recall.js';
import { packInjection } from '../../src/budget.js';
import { buildInjection } from '../../src/inject.js';

const setup = (overrides = {}) => {
  const db = makeDb();
  const tokenizer = makeTokenizer();
  const cfg = makeConfig(overrides);
  const project = ensureProject(db, ROOT, { now: 1_000 });
  return { db, tokenizer, cfg, project };
};

test('memory: project ids are stable and distinct per root', () => {
  const db = makeDb();
  const a = ensureProject(db, ROOT, { now: 1 });
  const again = ensureProject(db, ROOT, { now: 2 });
  const b = ensureProject(db, OTHER_ROOT, { now: 3 });
  assert.equal(a.id, again.id);
  assert.notEqual(a.id, b.id);
  assert.equal(a.name, 'alpha');
  db.close();
});

test('memory: create writes the row, the revision and both indexes', () => {
  const { db, tokenizer, cfg, project } = setup();
  const result = remember(db, tokenizer, cfg, {
    projectId: project.id,
    kind: 'fact',
    title: '部署端口固定 8188',
    body: 'ComfyUI 监听 127.0.0.1:8188',
    tags: 'deploy',
    source: 'user',
    now: 2_000,
  });
  assert.equal(result.action, 'created');
  assert.equal(result.memory.status, 'active');
  assert.equal(result.memory.version, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_rev WHERE memory_id = ?', result.memory.id).n, 1);
  assert.ok(db.get('SELECT COUNT(*) AS n FROM memory_fts WHERE memory_id = ?', result.memory.id).n > 0);
  assert.ok(db.get('SELECT COUNT(*) AS n FROM memory_bigram WHERE memory_id = ?', result.memory.id).n > 0);
  db.close();
});

test('memory: exact duplicates bump the existing row instead of growing the table', () => {
  const { db, tokenizer, cfg, project } = setup();
  const first = remember(db, tokenizer, cfg, { projectId: project.id, title: '部署端口 8188', body: '同一条内容', now: 1 });
  const second = remember(db, tokenizer, cfg, {
    projectId: project.id,
    title: '部署端口 8188',
    body: '同一条内容',
    confidence: 0.9,
    now: 2,
  });
  assert.equal(first.action, 'created');
  assert.equal(second.action, 'duplicate');
  assert.equal(second.memory.id, first.memory.id);
  assert.equal(second.memory.confidence, 0.9);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory').n, 1);
  db.close();
});

test('memory: near duplicates are reported, not silently written', () => {
  const { db, tokenizer, cfg, project } = setup({ memory: { mergeSimilarity: 0.5 } });
  remember(db, tokenizer, cfg, { projectId: project.id, title: '部署脚本使用 powershell 启动服务', body: 'a', now: 1 });
  const near = remember(db, tokenizer, cfg, {
    projectId: project.id,
    title: '部署脚本使用 powershell 启动服务并等待端口',
    body: 'b',
    now: 2,
  });
  assert.equal(near.action, 'near-duplicate');
  assert.ok(near.similarity >= 0.5);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory').n, 1);
  db.close();
});

test('memory: the same text in another project stays separate', () => {
  const { db, tokenizer, cfg, project } = setup();
  const other = ensureProject(db, OTHER_ROOT, { now: 1 });
  remember(db, tokenizer, cfg, { projectId: project.id, title: '端口 8188', body: 'x', now: 1 });
  remember(db, tokenizer, cfg, { projectId: other.id, title: '端口 8188', body: 'x', now: 1 });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory').n, 2);
  const alpha = recall(db, tokenizer, cfg, { projectId: project.id, query: '端口' });
  assert.equal(alpha.candidates.length, 1);
  db.close();
});

test('memory: update appends a revision and restore brings the old body back', () => {
  const { db, tokenizer, cfg, project } = setup();
  const created = remember(db, tokenizer, cfg, { projectId: project.id, title: 't', body: 'v1', now: 1 });
  const updated = updateMemory(db, tokenizer, cfg, { id: created.memory.id, body: 'v2', now: 2 });
  assert.equal(updated.version, 2);
  assert.equal(updated.body, 'v2');
  const restored = restoreRevision(db, tokenizer, { id: created.memory.id, version: 1, now: 3 });
  assert.equal(restored.body, 'v1');
  assert.equal(restored.version, 3);
  db.close();
});

test('memory: archived rows leave the index and are not recalled', () => {
  const { db, tokenizer, cfg, project } = setup();
  const created = remember(db, tokenizer, cfg, { projectId: project.id, title: '即将归档的记忆', body: '内容', now: 1 });
  assert.equal(recall(db, tokenizer, cfg, { projectId: project.id, query: '归档' }).candidates.length, 1);
  setMemoryStatus(db, tokenizer, created.memory.id, 'archived', { reason: 'test', now: 2 });
  assert.equal(recall(db, tokenizer, cfg, { projectId: project.id, query: '归档' }).candidates.length, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory_fts WHERE memory_id = ?', created.memory.id).n, 0);
  assert.equal(getMemory(db, created.memory.id).status, 'archived');
  db.close();
});

test('memory: tombstone keeps bytes and purge removes them', () => {
  const { db, tokenizer, cfg, project } = setup();
  const created = remember(db, tokenizer, cfg, { projectId: project.id, title: '删除测试', body: '内容', now: 1 });
  setMemoryStatus(db, tokenizer, created.memory.id, 'tombstone', { reason: 'user asked', now: 2 });
  const tomb = getMemory(db, created.memory.id);
  assert.equal(tomb.status, 'tombstone');
  assert.equal(tomb.body, '内容');
  assert.equal(tomb.deleted_reason, 'user asked');
  const purged = purgeMemory(db, created.memory.id);
  assert.equal(purged.id, created.memory.id);
  assert.equal(getMemory(db, created.memory.id), undefined);
  db.close();
});

test('memory: lifecycle ages rows out and never demotes pinned ones', () => {
  const { db, tokenizer, cfg, project } = setup({ memory: { staleAfterDays: 10, archiveAfterDays: 20 } });
  const now = 100 * 86_400_000;
  const old = remember(db, tokenizer, cfg, { projectId: project.id, title: '旧记忆', body: 'x', now: 0 });
  const pinned = remember(db, tokenizer, cfg, { projectId: project.id, title: '钉住', body: 'y', now: 0, pinned: true });
  const report = lifecyclePass(db, cfg, { projectId: project.id, now });
  assert.equal(report.staled, 1);
  assert.equal(getMemory(db, old.memory.id).status, 'stale');
  assert.equal(getMemory(db, pinned.memory.id).status, 'active');
  const later = 200 * 86_400_000;
  const second = lifecyclePass(db, cfg, { projectId: project.id, now: later });
  assert.equal(second.archived, 1);
  assert.equal(getMemory(db, old.memory.id).status, 'archived');
  db.close();
});

test('memory: conflicts are links, never overwrites', () => {
  const { db, tokenizer, cfg, project } = setup();
  const a = remember(db, tokenizer, cfg, { projectId: project.id, title: '端口是 8188', body: 'a', now: 1 });
  const b = remember(db, tokenizer, cfg, { projectId: project.id, title: '端口是 8189', body: 'b', now: 1 });
  const links = markConflict(db, a.memory.id, b.memory.id, { now: 2 });
  assert.equal(links.length, 1);
  assert.equal(links[0].rel, 'contradicts');
  assert.equal(links[0].from_id, a.memory.id);
  assert.equal(links[0].to_id, b.memory.id);
  assert.equal(getMemory(db, a.memory.id).body, 'a');
  assert.equal(getMemory(db, b.memory.id).body, 'b');
  db.close();
});

test('memory: similarity ranks identical above unrelated text', () => {
  const tokenizer = makeTokenizer();
  assert.equal(similarity(tokenizer, '部署端口 8188', '部署端口 8188'), 1);
  assert.ok(similarity(tokenizer, '部署端口 8188', '完全无关的另一句话') < 0.2);
});

test('memory: kind falls back to fact and stats group by status', () => {
  const { db, tokenizer, cfg, project } = setup();
  remember(db, tokenizer, cfg, { projectId: project.id, kind: 'not-a-kind', title: 't1', body: 'b', now: 1 });
  assert.ok(MEMORY_KINDS.has(getMemory(db, listMemories(db, project.id)[0].id).kind));
  const stats = memoryStats(db, project.id);
  assert.equal(stats.byStatus.active, 1);
  assert.equal(stats.ftsRows, 1);
  db.close();
});

test('recall: bm25 and bigram channels both find a Chinese match', () => {
  const { db, tokenizer, cfg, project } = setup();
  remember(db, tokenizer, cfg, {
    projectId: project.id,
    title: '构建产物目录',
    body: 'pnpm build 的输出落在 dist 目录',
    tags: 'build',
    now: 1,
  });
  const tokens = tokenizer.tokenize('构建产物');
  const bm25 = searchBm25(db, tokens, { projectId: project.id, limit: 10 });
  const grams = searchBigram(db, tokenizer.grams('构建产物'), { projectId: project.id, limit: 10 });
  assert.equal(bm25.length, 1);
  assert.equal(grams.length, 1);
  assert.equal(bm25[0].id, grams[0].id);
  db.close();
});

test('recall: fusion rewards a document found by both channels', () => {
  const fused = fuse({
    bm25: [
      { id: 'a', rank: 1 },
      { id: 'b', rank: 2 },
    ],
    bigram: [
      { id: 'b', rank: 1 },
      { id: 'c', rank: 2 },
    ],
  });
  assert.equal(fused[0].id, 'b');
  assert.ok(fused[0].score > fused[1].score);
  assert.deepEqual(fused.find((entry) => entry.id === 'b').channels, { bm25: 2, bigram: 1 });
});

test('recall: unrelated queries return nothing', () => {
  const { db, tokenizer, cfg, project } = setup();
  remember(db, tokenizer, cfg, { projectId: project.id, title: '部署端口', body: '8188', now: 1 });
  assert.equal(recall(db, tokenizer, cfg, { projectId: project.id, query: '量子色动力学' }).candidates.length, 0);
  db.close();
});

test('recall: touch bumps hits and heat within bounds', () => {
  const { db, tokenizer, cfg, project } = setup();
  const created = remember(db, tokenizer, cfg, { projectId: project.id, title: '热度', body: 'x', now: 1 });
  touchMemories(db, [created.memory.id], 5);
  touchMemories(db, [created.memory.id], 6);
  const row = getMemory(db, created.memory.id);
  assert.equal(row.hits, 2);
  assert.ok(row.heat > 0 && row.heat <= 1);
  assert.equal(row.last_hit_at, 6);
  db.close();
});

test('recall: decay halves at the configured half-life', () => {
  const cfg = makeConfig({ memory: { decayHalfLifeDays: 10 } });
  const anchor = 1_000;
  const tenDays = 10 * 86_400_000;
  const row = { last_hit_at: anchor, updated_at: anchor };
  assert.ok(Math.abs(decayFactor(row, cfg, anchor + tenDays) - 0.5) < 0.01);
  assert.ok(decayFactor(row, cfg, anchor + tenDays * 2) < 0.3);
  assert.ok(decayFactor(row, cfg, anchor) > 0.99);
});

test('budget: content that fits keeps the full body and tier 0', () => {
  const cfg = makeConfig();
  const packed = packInjection([{ id: 'a', title: 't', body: 'short', kind: 'fact', score: 1 }], cfg);
  assert.equal(packed.tier, 0);
  assert.equal(packed.truncated, false);
  assert.match(packed.text, /short/);
});

test('budget: overflow degrades in tiers and respects the hard cap', () => {
  const cfg = makeConfig({ inject: { budgetChars: 200, hardCapChars: 260, maxItems: 4 } });
  const candidates = Array.from({ length: 4 }, (_, index) => ({
    id: `m${index}`,
    title: `记忆 ${index}`,
    body: '很长的正文'.repeat(120),
    kind: 'fact',
    score: 1 - index * 0.1,
  }));
  const packed = packInjection(candidates, cfg);
  assert.ok(packed.tier >= 1);
  assert.ok(packed.chars <= 260, `chars ${packed.chars}`);
  assert.equal(packed.truncated, true);
  assert.ok(packed.items.some((item) => item.truncated));
});

test('budget: maxItems and pinned priority are honoured', () => {
  const cfg = makeConfig({ inject: { budgetChars: 5000, maxItems: 2 } });
  const packed = packInjection(
    [
      { id: 'low', title: '低分', body: 'b', score: 0.1 },
      { id: 'pin', title: '钉住', body: 'b', score: 0.0, pinned: true },
      { id: 'high', title: '高分', body: 'b', score: 0.9 },
    ],
    cfg,
  );
  assert.equal(packed.items.length, 2);
  assert.equal(packed.items[0].id, 'pin');
  assert.equal(packed.items[1].id, 'high');
});

test('budget: overflow keeps whole entries instead of shredding every body', () => {
  const cfg = makeConfig({ inject: { budgetChars: 400, hardCapChars: 600, maxItems: 3 } });
  const candidates = [
    { id: 'top', title: '高优先', body: '完整的操作步骤：先做 A，再做 B，最后做 C。', kind: 'procedure', score: 1 },
    { id: 'mid', title: '中优先', body: '中等的正文内容，可以完整读到底。', kind: 'fact', score: 0.8 },
    { id: 'low', title: '低优先', body: '很长的低价值正文，会被整条丢弃而不是截断。'.repeat(30), kind: 'fact', score: 0.3 },
  ];
  const packed = packInjection(candidates, cfg);
  assert.equal(packed.chars <= 600, true, `chars ${packed.chars}`);
  assert.ok(packed.items.some((item) => item.id === 'top' && item.truncated === false), 'top entry must be kept whole');
  assert.ok(packed.items.some((item) => item.id === 'mid' && item.truncated === false), 'mid entry must be kept whole');
  // The entry that cannot be taken whole is the only one truncated; the
  // higher-priority entries are not shredded alongside it.
  const low = packed.items.find((item) => item.id === 'low');
  assert.ok(low, 'low entry is still rendered, but truncated');
  assert.equal(low.truncated, true);
  assert.match(packed.text, /先做 A，再做 B，最后做 C/);
});

test('budget: empty input renders nothing', () => {
  const packed = packInjection([], makeConfig());
  assert.equal(packed.text, '');
  assert.equal(packed.chars, 0);
});

test('recall: kind filter and includeArchived narrow or expand candidates', () => {
  const { db, tokenizer, cfg, project } = setup();
  const a = remember(db, tokenizer, cfg, { projectId: project.id, kind: 'pitfall', title: '部署端口冲突', body: '端口 8188 被占用', now: 1 });
  remember(db, tokenizer, cfg, { projectId: project.id, kind: 'decision', title: '部署端口约定', body: '端口 8188 固定用于出图', now: 2 });
  setMemoryStatus(db, tokenizer, a.memory.id, 'archived', { now: 3 });

  const onlyDecision = recall(db, tokenizer, cfg, { projectId: project.id, query: '端口 8188', kind: 'decision' });
  assert.equal(onlyDecision.candidates.length, 1);
  assert.equal(onlyDecision.candidates[0].row.kind, 'decision');

  const onlyPitfall = recall(db, tokenizer, cfg, { projectId: project.id, query: '端口 8188', kind: 'pitfall' });
  assert.equal(onlyPitfall.candidates.length, 0, 'archived pitfall is excluded by default');

  const withArchived = recall(db, tokenizer, cfg, { projectId: project.id, query: '端口 8188', kind: 'pitfall', includeArchived: true });
  assert.equal(withArchived.candidates.length, 1);
  assert.equal(withArchived.candidates[0].id, a.memory.id);
  db.close();
});

test('inject: pinned memories remain injected even when a query matches other memories', () => {
  const { db, tokenizer, cfg, project } = setup();
  const pinned = remember(db, tokenizer, cfg, {
    projectId: project.id,
    kind: 'decision',
    title: '架构红线约定',
    body: '禁止跳过门禁直接落库',
    pinned: true,
    now: 1,
  });
  remember(db, tokenizer, cfg, {
    projectId: project.id,
    kind: 'fact',
    title: '打包输出目录',
    body: 'dist 目录存放构建产物',
    now: 2,
  });
  const injection = buildInjection(db, tokenizer, cfg, { projectId: project.id, query: 'dist 构建产物' });
  assert.ok(injection.items.some((item) => item.id === pinned.memory.id), 'pinned memory must be preserved');
  assert.match(injection.text, /架构红线约定/);
  db.close();
});

test('memory: project-scoped id operations cannot reach across projects', () => {
  const { db, tokenizer, cfg, project } = setup();
  const other = ensureProject(db, OTHER_ROOT, { now: 2 });
  const mine = remember(db, tokenizer, cfg, {
    projectId: project.id, kind: 'fact', title: '本项目事实', body: '只属于 alpha', now: 3,
  }).memory;
  assert.equal(getMemory(db, mine.id, { projectId: other.id }), undefined);
  assert.equal(getMemory(db, mine.id, { projectId: project.id }).id, mine.id);
  assert.throws(
    () => updateMemory(db, tokenizer, cfg, { id: mine.id, projectId: other.id, body: '篡改', now: 4 }),
    /not found/,
  );
  assert.throws(
    () => setMemoryStatus(db, tokenizer, mine.id, 'archived', { projectId: other.id, now: 4 }),
    /not found/,
  );
  assert.equal(purgeMemory(db, mine.id, { projectId: other.id }), null);
  assert.equal(getMemory(db, mine.id).status, 'active', 'cross-project attempts changed nothing');
  // Same directory, different spelling: one project, not two.
  const respelled = ensureProject(db, `${ROOT.replaceAll('\\', '/')}/`, { now: 5 });
  assert.equal(respelled.id, project.id);
  db.close();
});

test('memory: lifecycle never demotes preferences and freezes pinned heat', () => {
  const { db, tokenizer, cfg, project } = setup();
  const pref = remember(db, tokenizer, cfg, {
    projectId: project.id, kind: 'preference', title: '回复偏好', body: '先给结论', now: 1,
  }).memory;
  const pinned = remember(db, tokenizer, cfg, {
    projectId: project.id, kind: 'fact', title: '固定事实', body: '热度不衰减', pinned: true, now: 1,
  }).memory;
  db.run('UPDATE memory SET heat = 0.9 WHERE id IN (?, ?)', pref.id, pinned.id);
  const later = 1 + 200 * 86_400_000;
  lifecyclePass(db, cfg, { projectId: project.id, now: later });
  assert.equal(getMemory(db, pref.id).status, 'active', 'preference survives 200 idle days');
  assert.equal(Number(getMemory(db, pinned.id).heat), 0.9, 'pinned heat is frozen');
  db.close();
});
