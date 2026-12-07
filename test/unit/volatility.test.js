import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb, makeTokenizer, makeConfig, ROOT } from '../helpers.js';
import { ensureProject, remember, updateMemory, getMemory } from '../../src/memory.js';
import { classifyVolatility, readVolatility, setMemoryVolatility } from '../../src/volatility.js';
import { proposeVolatileReviews } from '../../src/reflect.js';
import { approveProposal, rollbackProposal, getProposal } from '../../src/proposal.js';
import { pendingDigest } from '../../src/reminders.js';
import { buildInjection, VOLATILE_DUE_NOTE } from '../../src/inject.js';

const DAY = 86_400_000;
const NOW = 1_700_000_000_000;

const setup = (overrides = {}) => {
  const db = makeDb();
  const tokenizer = makeTokenizer();
  const cfg = makeConfig(overrides);
  const project = ensureProject(db, ROOT, { now: 1_000 });
  return { db, tokenizer, cfg, project };
};

test('volatility: classifier tiers follow kind defaults and content signals', () => {
  // env defaults to medium even with no content signal
  assert.equal(classifyVolatility({ kind: 'env', title: '部署目录', body: '数据放在用户主目录下' }).tier, 'medium');
  // a version number is a short signal
  const versioned = classifyVolatility({ kind: 'fact', title: 'Node 下限', body: '需要 Node >=24.9.0 才能启动' });
  assert.equal(versioned.tier, 'short');
  assert.ok(versioned.reasons.includes('version'));
  // superlative + model name (the LoRA case) is short
  const lora = classifyVolatility({ kind: 'fact', title: '出图搭配', body: '生成二次元图片搭配 agnes 的 LoRA 效果最好' });
  assert.equal(lora.tier, 'short');
  assert.ok(lora.reasons.includes('superlative'));
  assert.ok(lora.reasons.includes('model-name'));
  // a plain internal preference has no expiry
  assert.equal(classifyVolatility({ kind: 'preference', title: '发布窗口', body: '我们的发布窗口是每周三' }).tier, null);
  // a pitfall bound to one version is only medium
  assert.equal(classifyVolatility({ kind: 'pitfall', title: '旧版本崩溃', body: '在 1.2.3 版本下会崩溃' }).tier, 'medium');
  // a procedure referencing an external tool is medium
  assert.equal(classifyVolatility({ kind: 'procedure', title: '部署流程', body: '用 docker compose 启动服务' }).tier, 'medium');
});

test('volatility: manual tags win over signals', () => {
  const body = '需要 Node >=24.9.0';
  assert.equal(classifyVolatility({ kind: 'fact', title: 'Node 下限', body, tags: 'permanent' }).tier, null);
  assert.equal(classifyVolatility({ kind: 'fact', title: 'Node 下限', body, tags: 'stable' }).tier, null);
  const forced = classifyVolatility({ kind: 'preference', title: '发布窗口', body: '每周三发布', tags: 'volatile' });
  assert.equal(forced.tier, 'medium');
  assert.ok(forced.reasons.includes('tag:volatile'));
});

test('volatility: remember stamps the tag and review deadline; manual input is respected', () => {
  const { db, tokenizer, cfg, project } = setup();
  const created = remember(db, tokenizer, cfg, {
    projectId: project.id, kind: 'fact', title: 'Node 下限', body: '需要 Node >=24.9.0', source: 'user', now: NOW,
  });
  const vol = readVolatility(created.memory);
  assert.equal(vol.tier, 'short');
  assert.equal(vol.reviewAfter, NOW + 30 * DAY);
  assert.equal(vol.manual, false);

  const manual = remember(db, tokenizer, cfg, {
    projectId: project.id, kind: 'fact', title: '模型版本备忘', body: '当前用 agnes/agnes-3.0-flash',
    source: 'user', now: NOW, meta: { volatility: { tier: 'medium' } },
  });
  const manualVol = readVolatility(manual.memory);
  assert.equal(manualVol.tier, 'medium');
  assert.equal(manualVol.manual, true);
  assert.equal(manualVol.reviewAfter, NOW + 90 * DAY);

  const stable = remember(db, tokenizer, cfg, {
    projectId: project.id, kind: 'fact', title: '版本无关的事实', body: '需要 Node >=24.9.0 但我判定稳定',
    source: 'user', now: NOW, meta: { volatility: null },
  });
  const stableVol = readVolatility(stable.memory);
  assert.equal(stableVol.tier, null);
  assert.equal(stableVol.manual, true);
  db.close();
});

test('volatility: updateMemory reclassifies, but never overrides a manual tag', () => {
  const { db, tokenizer, cfg, project } = setup();
  const created = remember(db, tokenizer, cfg, {
    projectId: project.id, kind: 'preference', title: '发布窗口', body: '每周三发布', source: 'user', now: NOW,
  });
  assert.equal(readVolatility(created.memory), null);
  const updated = updateMemory(db, tokenizer, cfg, {
    id: created.memory.id, body: '改到周三发布，宿主需要 Node >=24.9.0', now: NOW + DAY,
  });
  const vol = readVolatility(updated);
  assert.equal(vol.tier, 'short');
  assert.equal(vol.reviewAfter, NOW + DAY + 30 * DAY);
  assert.equal(vol.lastVerifiedAt, null);

  setMemoryVolatility(db, created.memory.id, 'medium', { now: NOW + DAY, cfg });
  const afterManualUpdate = updateMemory(db, tokenizer, cfg, {
    id: created.memory.id, body: '又改了，价格是 100 元', now: NOW + 2 * DAY,
  });
  const manualVol = readVolatility(afterManualUpdate);
  assert.equal(manualVol.tier, 'medium');
  assert.equal(manualVol.manual, true);
  db.close();
});

test('volatility: due review proposal applies as a renewal and rolls back', () => {
  const { db, tokenizer, cfg, project } = setup();
  const created = remember(db, tokenizer, cfg, {
    projectId: project.id, kind: 'fact', title: '出图搭配', body: '搭配某 LoRA 效果最好',
    source: 'user', now: NOW, meta: { volatility: { tier: 'short', reviewAfter: NOW - 1_000 } },
  });
  const proposals = proposeVolatileReviews({ db, cfg, now: NOW }, { projectId: project.id });
  assert.equal(proposals.length, 1);
  // no duplicate while one is open
  assert.equal(proposeVolatileReviews({ db, cfg, now: NOW }, { projectId: project.id }).length, 0);
  // the digest (dock inbox source) carries the new kind with a readable summary
  const digest = pendingDigest(db, { now: NOW });
  assert.equal(digest.byKind.memory_review, 1);
  assert.ok(digest.items[0].summary.includes('复核易过期记忆'));

  const approveAt = NOW + 5_000;
  const applied = approveProposal(db, cfg, proposals[0].proposalId, { actor: 'user', now: approveAt }, { tokenizer });
  assert.equal(applied.proposal.status, 'applied');
  const renewed = readVolatility(getMemory(db, created.memory.id));
  assert.equal(renewed.lastVerifiedAt, approveAt);
  assert.equal(renewed.reviewAfter, approveAt + 30 * DAY);

  rollbackProposal(db, cfg, proposals[0].proposalId, { actor: 'user', now: approveAt + 1_000, tokenizer });
  const restored = readVolatility(getMemory(db, created.memory.id));
  assert.equal(restored.reviewAfter, NOW - 1_000);
  assert.equal(restored.lastVerifiedAt, null);
  assert.equal(getProposal(db, proposals[0].proposalId).status, 'rolled_back');
  db.close();
});

test('volatility: patrol backfills tags onto legacy rows and proposes their review', () => {
  const offCfg = makeConfig({ volatility: { enabled: false } });
  const { db, tokenizer, project } = setup();
  const created = remember(db, tokenizer, offCfg, {
    projectId: project.id, kind: 'fact', title: '旧版本备忘', body: '当时需要 Node >=24.9.0', source: 'user', now: NOW - 40 * DAY,
  });
  assert.equal(readVolatility(created.memory), null); // written while tagging was off

  const cfg = makeConfig();
  const proposals = proposeVolatileReviews({ db, cfg, now: NOW }, { projectId: project.id });
  assert.equal(proposals.length, 1);
  const vol = readVolatility(getMemory(db, created.memory.id));
  assert.equal(vol.tier, 'short');
  assert.equal(vol.reviewAfter, NOW - 40 * DAY + 30 * DAY); // anchored at updated_at → already due
  db.close();
});

test('volatility: injection flags only overdue volatile memories', () => {
  const { db, tokenizer, cfg, project } = setup();
  remember(db, tokenizer, cfg, {
    projectId: project.id, kind: 'fact', title: '到期的搭配备忘', body: '搭配某 LoRA 效果最好',
    source: 'user', now: NOW, meta: { volatility: { tier: 'short', reviewAfter: NOW - 1_000 } },
  });
  remember(db, tokenizer, cfg, {
    projectId: project.id, kind: 'fact', title: '未到期的搭配备忘', body: '搭配某 LoRA 效果很好',
    source: 'user', now: NOW, meta: { volatility: { tier: 'short', reviewAfter: NOW + 10 * DAY } },
  });
  const injection = buildInjection(db, tokenizer, cfg, { projectId: project.id, query: '', now: NOW });
  assert.ok(injection.text.includes('到期的搭配备忘'));
  assert.ok(injection.text.includes('未到期的搭配备忘'));
  assert.equal(injection.text.split(VOLATILE_DUE_NOTE).length - 1, 1);
  db.close();
});
