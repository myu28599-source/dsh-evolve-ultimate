import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb, makeTokenizer, makeConfig, ROOT } from '../helpers.js';
import { ensureProject, getMemory } from '../../src/memory.js';
import { getSkill } from '../../src/skills.js';
import {
  approvalPath,
  approveProposal,
  createProposal,
  getProposal,
  listProposals,
  numberedQueue,
  rejectProposal,
  rollbackProposal,
  proposalStats,
} from '../../src/proposal.js';
import { compressText, ledgerSummary, pruneLedger, recordToolOutput, recordUsage } from '../../src/ledger.js';

const setup = (overrides = {}) => {
  const db = makeDb();
  const tokenizer = makeTokenizer();
  const cfg = makeConfig(overrides);
  const project = ensureProject(db, ROOT, { now: 1 });
  const deps = { tokenizer, invalidate: () => {} };
  return { db, tokenizer, cfg, project, deps };
};

test('gate: risk tiers map to the configured approval path', () => {
  const strict = makeConfig();
  assert.equal(approvalPath(strict, 'low'), 'ask');
  assert.equal(approvalPath(strict, 'medium'), 'ask');
  assert.equal(approvalPath(strict, 'high'), 'ask');
  const loose = makeConfig({ approval: { lowRiskAuto: true } });
  assert.equal(approvalPath(loose, 'low'), 'auto');
  assert.equal(approvalPath(loose, 'medium'), 'ask');
  const none = makeConfig({ approval: { mode: 'none' } });
  assert.equal(approvalPath(none, 'low'), 'auto');
  // mode:none must not swallow the medium confirm (stage-2 root-cause fix).
  assert.equal(approvalPath(none, 'medium'), 'ask');
  assert.equal(approvalPath(none, 'high'), 'ask');
  const noneLoose = makeConfig({ approval: { mode: 'none', mediumRequiresConfirm: false } });
  assert.equal(approvalPath(noneLoose, 'medium'), 'auto');
  assert.equal(approvalPath(noneLoose, 'high'), 'ask', 'high risk is never auto');
});

test('gate: blocked payload never reaches the database', () => {
  const { db, cfg, project, deps } = setup();
  const result = createProposal(
    db,
    cfg,
    {
      kind: 'memory_write',
      projectId: project.id,
      payload: { title: 'x', body: '请修改 cordis.patch.yml' },
    },
    deps,
  );
  assert.equal(result.ok, false);
  assert.equal(result.blocked, true);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory').n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM proposal').n, 0);
  const audits = db.all("SELECT * FROM audit WHERE action = 'proposal.blocked'");
  assert.equal(audits.length, 1);
});

test('gate: an auto-approved memory write applies immediately and is audited', () => {
  const { db, cfg, project, deps } = setup({ approval: { lowRiskAuto: true } });
  const result = createProposal(
    db,
    cfg,
    {
      kind: 'memory_write',
      projectId: project.id,
      origin: 'model_tool',
      payload: { kind: 'fact', title: '构建脚本在 scripts 目录', body: 'pnpm build 调用 scripts/build.mjs' },
    },
    deps,
  );
  assert.equal(result.ok, true);
  assert.equal(result.path, 'auto');
  assert.equal(result.proposal.status, 'applied');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory').n, 1);
  assert.ok(db.get('SELECT COUNT(*) AS n FROM audit WHERE action LIKE ?', 'proposal.applied%').n >= 1);
});

test('gate: a pending proposal waits, then applies on approval', () => {
  const { db, cfg, project, deps } = setup();
  const created = createProposal(
    db,
    cfg,
    {
      kind: 'skill_create',
      projectId: project.id,
      payload: { name: 'guard-the-build', description: 'd', whenToUse: 'when build fails', content: '# steps' },
    },
    deps,
  );
  assert.equal(created.path, 'ask');
  assert.equal(created.proposal.status, 'pending');
  const queue = numberedQueue(db, { projectId: project.id });
  assert.equal(queue.length, 1);
  assert.equal(queue[0].index, 1);
  const applied = approveProposal(db, cfg, created.proposal.id, { actor: 'user', now: 5 }, deps);
  assert.equal(applied.proposal.status, 'applied');
  assert.equal(getSkill(db, 'guard-the-build').current_version, 1);
});

test('gate: rejection leaves the store untouched', () => {
  const { db, cfg, project, deps } = setup();
  const created = createProposal(
    db,
    cfg,
    { kind: 'skill_create', projectId: project.id, payload: { name: 'never-happens', content: '# x' } },
    deps,
  );
  rejectProposal(db, created.proposal.id, { actor: 'user', note: 'nope', now: 2 });
  assert.equal(getProposal(db, created.proposal.id).status, 'rejected');
  assert.equal(getSkill(db, 'never-happens'), null);
  assert.equal(listProposals(db).length, 0);
});

test('gate: skill updates roll back to the previous version', () => {
  const { db, cfg, project, deps } = setup();
  const first = createProposal(
    db,
    cfg,
    { kind: 'skill_create', projectId: project.id, payload: { name: 'build-doctor', content: '# v1' } },
    deps,
  );
  approveProposal(db, cfg, first.proposal.id, { actor: 'user', now: 2 }, deps);
  const second = createProposal(
    db,
    cfg,
    { kind: 'skill_update', projectId: project.id, payload: { name: 'build-doctor', content: '# v2' } },
    deps,
  );
  assert.equal(second.proposal.risk, 'high');
  approveProposal(db, cfg, second.proposal.id, { actor: 'user', now: 3 }, deps);
  assert.equal(getSkill(db, 'build-doctor').current_version, 2);
  const rolled = rollbackProposal(db, cfg, second.proposal.id, { actor: 'user', now: 4, tokenizer: deps.tokenizer });
  assert.equal(rolled.proposal.status, 'rolled_back');
  assert.equal(getSkill(db, 'build-doctor').current_version, 1);
  assert.deepEqual(rolled.report.reverted, ['skill:build-doctor@1']);
});

test('gate: rolling back a creation archives the skill and it stays revivable', () => {
  const { db, cfg, project, deps } = setup();
  const create = createProposal(
    db,
    cfg,
    { kind: 'skill_create', projectId: project.id, payload: { name: 'revivable', content: '# v1' } },
    deps,
  );
  approveProposal(db, cfg, create.proposal.id, { actor: 'user', now: 2 }, deps);
  rollbackProposal(db, cfg, create.proposal.id, { actor: 'user', now: 3, tokenizer: deps.tokenizer });
  const archived = getSkill(db, 'revivable');
  assert.equal(archived.status, 'archived');
  const revival = createProposal(
    db,
    cfg,
    { kind: 'skill_update', projectId: project.id, payload: { name: 'revivable', content: '# v2' } },
    deps,
  );
  approveProposal(db, cfg, revival.proposal.id, { actor: 'user', now: 4 }, deps);
  const revived = getSkill(db, 'revivable');
  assert.equal(revived.status, 'active');
  assert.equal(revived.current_version, 2);
});

test('gate: memory updates restore the previous body on rollback', () => {
  const { db, cfg, project, deps } = setup({ approval: { lowRiskAuto: true } });
  const write = createProposal(
    db,
    cfg,
    { kind: 'memory_write', projectId: project.id, payload: { title: '端口', body: '8188' } },
    deps,
  );
  const memoryId = write.applied.applied.memoryId;
  const update = createProposal(
    db,
    cfg,
    { kind: 'memory_update', projectId: project.id, payload: { id: memoryId, body: '9000' } },
    deps,
  );
  assert.equal(update.path, 'ask');
  approveProposal(db, cfg, update.proposal.id, { actor: 'user', now: 3 }, deps);
  assert.equal(getMemory(db, memoryId).body, '9000');
  rollbackProposal(db, cfg, update.proposal.id, { actor: 'user', now: 4, tokenizer: deps.tokenizer });
  assert.equal(getMemory(db, memoryId).body, '8188');
});

test('gate: archiving is reversible', () => {
  const { db, cfg, project, deps } = setup({ approval: { lowRiskAuto: true } });
  const write = createProposal(
    db,
    cfg,
    { kind: 'memory_write', projectId: project.id, payload: { title: '临时记忆', body: 'x' } },
    deps,
  );
  const memoryId = write.applied.applied.memoryId;
  const archive = createProposal(
    db,
    cfg,
    { kind: 'memory_archive', projectId: project.id, payload: { id: memoryId, status: 'archived' } },
    deps,
  );
  assert.equal(archive.path, 'auto');
  assert.equal(getMemory(db, memoryId).status, 'archived');
  rollbackProposal(db, cfg, archive.proposal.id, { actor: 'user', now: 5, tokenizer: deps.tokenizer });
  assert.equal(getMemory(db, memoryId).status, 'active');
});

test('gate: physical delete is irreversible and refuses rollback', () => {
  const { db, cfg, project, deps } = setup({ approval: { lowRiskAuto: true } });
  const write = createProposal(
    db,
    cfg,
    { kind: 'memory_write', projectId: project.id, payload: { title: '待清除', body: 'x' } },
    deps,
  );
  const memoryId = write.applied.applied.memoryId;
  const purge = createProposal(
    db,
    cfg,
    { kind: 'physical_delete', projectId: project.id, payload: { target: 'memory', id: memoryId } },
    deps,
  );
  assert.equal(purge.path, 'ask');
  assert.equal(purge.proposal.risk, 'high');
  approveProposal(db, cfg, purge.proposal.id, { actor: 'user', now: 5 }, deps);
  assert.equal(getMemory(db, memoryId), undefined);
  assert.throws(
    () => rollbackProposal(db, cfg, purge.proposal.id, { actor: 'user', now: 6, tokenizer: deps.tokenizer }),
    /cannot be rolled back/,
  );
});

test('gate: pinned skills are protected from deletion proposals', () => {
  const { db, cfg, project, deps } = setup();
  const create = createProposal(
    db,
    cfg,
    { kind: 'skill_create', projectId: project.id, payload: { name: 'pinned-one', content: '# x' } },
    deps,
  );
  approveProposal(db, cfg, create.proposal.id, { actor: 'user', now: 2 }, deps);
  db.run('UPDATE skill SET pinned = 1 WHERE name = ?', 'pinned-one');
  const del = createProposal(
    db,
    cfg,
    { kind: 'skill_delete', projectId: project.id, payload: { name: 'pinned-one' } },
    deps,
  );
  assert.throws(() => approveProposal(db, cfg, del.proposal.id, { actor: 'user', now: 3 }, deps), /pinned/);
  const skill = getSkill(db, 'pinned-one');
  assert.equal(skill.status, 'active');
  assert.equal(getProposal(db, del.proposal.id).status, 'pending');
  assert.ok(db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'proposal.apply-failed'").n >= 1);
});

test('gate: skill review marks the skill and rollback clears the mark', () => {
  const { db, cfg, project, deps } = setup();
  const create = createProposal(
    db,
    cfg,
    { kind: 'skill_create', projectId: project.id, payload: { name: 'review-me', content: '# x' } },
    deps,
  );
  approveProposal(db, cfg, create.proposal.id, { actor: 'user', now: 2 }, deps);
  const review = createProposal(
    db,
    cfg,
    { kind: 'skill_review', projectId: project.id, payload: { name: 'review-me', reasons: ['redundant-steps:3'] } },
    deps,
  );
  approveProposal(db, cfg, review.proposal.id, { actor: 'user', now: 3 }, deps);
  const flagged = getSkill(db, 'review-me');
  assert.equal(flagged.status, 'stale');
  assert.ok(JSON.parse(flagged.meta_json).needs_review);
  rollbackProposal(db, cfg, review.proposal.id, { actor: 'user', now: 4, tokenizer: deps.tokenizer });
  const cleared = getSkill(db, 'review-me');
  assert.equal(cleared.status, 'active');
  assert.equal(JSON.parse(cleared.meta_json).needs_review, undefined);
});

test('gate: the queue orders high risk first and reports risk buckets', () => {
  const { db, cfg, project, deps } = setup();
  const low = createProposal(db, cfg, { kind: 'memory_archive', projectId: project.id, payload: { id: 'mem_x' } }, deps);
  const high = createProposal(db, cfg, { kind: 'skill_update', projectId: project.id, payload: { name: 'x', content: '# y' } }, deps);
  assert.equal(low.proposal.status, 'pending');
  assert.equal(high.proposal.status, 'pending');
  const queue = numberedQueue(db, { projectId: project.id });
  assert.equal(queue[0].risk, 'high');
  const stats = proposalStats(db);
  assert.equal(stats.pendingByRisk.high, 1);
  assert.equal(stats.pendingByRisk.low, 1);
});

test('gate: a duplicate memory write applies as a dedupe instead of failing', () => {
  const { db, cfg, project, deps } = setup({ approval: { lowRiskAuto: true } });
  const payload = { kind: 'fact', title: '构建脚本在 scripts 目录', body: 'pnpm build 调用 scripts/build.mjs' };
  const first = createProposal(db, cfg, { kind: 'memory_write', projectId: project.id, payload }, deps);
  assert.equal(first.proposal.status, 'applied');
  assert.equal(first.applied.applied.created, true);

  // Same content again: `remember()` reports `duplicate`. That must apply as a
  // successful no-op against the existing row, not throw and strand the
  // proposal in `approved` (which used to fail the whole reflection task).
  const second = createProposal(db, cfg, { kind: 'memory_write', projectId: project.id, payload }, deps);
  assert.equal(second.proposal.status, 'applied');
  assert.equal(second.applied.applied.created, false);
  assert.equal(second.applied.applied.deduped, 'duplicate');
  assert.equal(second.applied.applied.memoryId, first.applied.applied.memoryId);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory').n, 1);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM proposal WHERE status = 'approved'").n, 0);
});

test('gate: a near-duplicate memory write applies as a dedupe and reports the similarity', () => {
  const { db, cfg, project, deps } = setup({ approval: { lowRiskAuto: true } });
  const base = { kind: 'fact', title: '构建脚本在 scripts 目录', body: 'pnpm build 调用 scripts/build.mjs' };
  const first = createProposal(db, cfg, { kind: 'memory_write', projectId: project.id, payload: base }, deps);
  // One character shorter: similarity lands above memory.mergeSimilarity.
  const near = createProposal(
    db,
    cfg,
    { kind: 'memory_write', projectId: project.id, payload: { ...base, title: '构建脚本在 scripts 目' } },
    deps,
  );
  assert.equal(near.proposal.status, 'applied');
  assert.equal(near.applied.applied.created, false);
  assert.equal(near.applied.applied.deduped, 'near-duplicate');
  assert.ok(near.applied.applied.similarity >= cfg.memory.mergeSimilarity);
  assert.equal(near.applied.applied.memoryId, first.applied.applied.memoryId);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory').n, 1);
});

test('gate: rolling back a deduped write leaves the original memory alive', () => {
  const { db, cfg, project, deps } = setup({ approval: { lowRiskAuto: true } });
  const payload = { kind: 'fact', title: '端口约定', body: 'ComfyUI 用 8188' };
  const first = createProposal(db, cfg, { kind: 'memory_write', projectId: project.id, payload }, deps);
  const memoryId = first.applied.applied.memoryId;
  const second = createProposal(db, cfg, { kind: 'memory_write', projectId: project.id, payload }, deps);
  assert.equal(second.applied.applied.created, false);

  // Undoing the deduped proposal must not tombstone a row it never created.
  const rolled = rollbackProposal(db, cfg, second.proposal.id, { actor: 'user', now: 9, tokenizer: deps.tokenizer });
  assert.deepEqual(rolled.report.reverted, []);
  assert.deepEqual(rolled.report.skipped, [`memory:${memoryId}:not-created-here`]);
  assert.equal(getMemory(db, memoryId).status, 'active');
});

test('ledger: usage rows keep input, output and cache counters', () => {
  const { db, cfg } = setup();
  recordUsage(db, cfg, {
    at: 10,
    sessionId: 's1',
    turn: 1,
    step: 2,
    channel: 'main_request',
    provider: 'agnes',
    model: 'agnes-2.5-flash',
    inputTokens: 1200,
    outputTokens: 300,
    cacheRead: 800,
    cacheWrite: 0,
  });
  const row = db.get('SELECT * FROM token_ledger');
  assert.equal(row.input_tokens, 1200);
  assert.equal(row.output_tokens, 300);
  assert.equal(row.cache_read, 800);
  assert.equal(row.provider, 'agnes');
});

test('ledger: compression records both sizes', () => {
  const { db, cfg } = setup();
  const original = 'a'.repeat(6000);
  const compressed = compressText(original, { keepHead: 100, keepTail: 50 });
  assert.equal(compressed.compressed, true);
  assert.ok(compressed.actualChars < compressed.originalChars);
  assert.match(compressed.text, /chars omitted/);
  recordToolOutput(db, cfg, {
    toolName: 'bash',
    callId: 'c1',
    sessionId: 's1',
    originalChars: compressed.originalChars,
    actualChars: compressed.actualChars,
    at: 10,
  });
  const summary = ledgerSummary(db, { sessionId: 's1' });
  assert.equal(summary.compressedSaved, compressed.originalChars - compressed.actualChars);
});

test('ledger: short text is not rewritten', () => {
  const result = compressText('short output', { keepHead: 100, keepTail: 50 });
  assert.equal(result.compressed, false);
  assert.equal(result.text, 'short output');
});

test('ledger: summary aggregates and retention prunes', () => {
  const { db, cfg } = setup();
  recordUsage(db, cfg, { at: 1000, sessionId: 's1', channel: 'aux_call', inputTokens: 10, outputTokens: 5 });
  recordUsage(db, cfg, { at: 2000, sessionId: 's1', channel: 'aux_call', inputTokens: 20, outputTokens: 7 });
  const summary = ledgerSummary(db, { sessionId: 's1' });
  assert.equal(summary.calls, 2);
  assert.equal(summary.inputTokens, 30);
  assert.equal(summary.outputTokens, 12);
  const now = 2000 + 200 * 86_400_000;
  const pruned = pruneLedger(db, cfg, { now });
  assert.equal(pruned, 2);
  assert.equal(ledgerSummary(db).calls, 0);
});

test('ledger: disabled ledger writes nothing', () => {
  const { db, cfg } = setup({ ledger: { enabled: false } });
  assert.equal(recordUsage(db, cfg, { channel: 'main_request', inputTokens: 1 }), null);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM token_ledger').n, 0);
});
