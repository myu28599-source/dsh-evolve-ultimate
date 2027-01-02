/**
 * Scenario tests: the acceptance table from the brief, exercised end to end
 * through the real plugin entry (`apply`) rather than module internals.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../../index.js';
import { fakeContext } from '../helpers.js';

const ROOT = 'C:\\work\\scenario';

function boot({ root = ROOT, dataDir, config = {} } = {}) {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), 'evolve-scn-'));
  const fake = fakeContext({ root });
  const engine = apply(fake.ctx, { dataDir: dir, ...config });
  return {
    ...fake,
    engine,
    dir,
    exec: (sessionId = 's1') => ({ agent: { id: sessionId } }),
    tool: (name) => fake.tools.get(name),
    async start(sessionId = 's1') {
      await fake.ctx.emit('agent/created', { agent: { id: sessionId }, source: 'startup' });
    },
    async close({ keepData = false } = {}) {
      for (const dispose of [...fake.disposers].reverse()) {
        try {
          if (typeof dispose === 'function') dispose();
        } catch {
          /* ignore */
        }
      }
      if (!keepData) rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function say(app, text, sessionId = 's1', seq = 1) {
  await app.ctx.emit(
    'session/event',
    { id: sessionId, header: { cwd: ROOT } },
    { type: 'user/message', seq, data: { message: { content: [{ type: 'text', text }] } } },
  );
}

async function endTurn(app, sessionId = 's1', seq = 2) {
  await app.ctx.emit(
    'session/event',
    { id: sessionId, header: { cwd: ROOT } },
    { type: 'turn/end', seq, data: { turn: seq, reason: { kind: 'completed' } } },
  );
}

async function runTool(app, name, args, callId, sessionId = 's1', seq = 1) {
  await app.ctx.emit(
    'session/event',
    { id: sessionId, header: { cwd: ROOT } },
    { type: 'tool/call', seq, data: { turn: seq, callId, name, arguments: args } },
  );
  await app.ctx.emit(
    'session/event',
    { id: sessionId, header: { cwd: ROOT } },
    { type: 'tool/result', seq: seq + 1, data: { turn: seq, message: { callId, toolName: name, isError: false } } },
  );
}

test('scenario: a repeated request grows a skill that then mounts', async () => {
  const app = boot();
  try {
    await app.start('s1');
    for (let i = 0; i < 3; i += 1) {
      await say(app, '再帮我跑一次构建并检查产物', 's1', i + 1);
      await runTool(app, 'bash', '{"command":"npm run build"}', `tc_${i}`, 's1', i + 1);
      await runTool(app, 'read', '{"path":"dist/index.js"}', `tr_${i}`, 's1', i + 1);
      await endTurn(app, 's1', i + 1);
    }
    await app.tool('evolve_scheduler').execute({ action: 'run', isIdle: true }, app.exec('s1'));

    const queue = await app.tool('evolve_review').execute({ action: 'list' }, app.exec('s1'));
    const draft = queue.queue.find((row) => row.kind === 'skill_create');
    assert.ok(draft, 'a skill draft was raised from repetition');

    await app.tool('evolve_review').execute({ action: 'approve', id: draft.id }, app.exec('s1'));
    const provider = app.providers[0];
    const skills = await provider.list({ cwd: ROOT });
    assert.equal(skills.length, 1, 'approved draft is mounted in the catalog');

    const detail = await app.tool('evolve_skill_read').execute({ name: skills[0].name }, app.exec('s1'));
    assert.match(detail.content, /When to use/);
  } finally {
    await app.close();
  }
});

test('scenario: a repeated error triggers reflection with evidence', async () => {
  const app = boot({ config: { approval: { lowRiskAuto: true } } });
  try {
    await app.start('s1');
    for (let i = 0; i < 3; i += 1) {
      await app.ctx.emit(
        'session/event',
        { id: 's1', header: { cwd: ROOT } },
        {
          type: 'tool/result',
          seq: i + 1,
          data: {
            turn: 1,
            step: i + 1,
            message: { role: 'tool', toolName: 'bash', content: [] },
            error: { name: 'ToolError', code: 'exit_1', reason: 'command failed' },
          },
        },
      );
    }
    await endTurn(app, 's1', 10);
    await app.tool('evolve_scheduler').execute({ action: 'run', isIdle: true }, app.exec('s1'));

    const pitfall = app.engine.db.get("SELECT * FROM memory WHERE kind = 'pitfall'");
    assert.ok(pitfall, 'repeated failures produced a pitfall memory');
    assert.match(pitfall.title, /重复错误/);
    const audit = app.engine.db.get("SELECT * FROM audit WHERE action LIKE '%memory%'");
    assert.ok(audit, 'the write is audited');
  } finally {
    await app.close();
  }
});

test('scenario: an over-age skill is archived and leaves the catalog', async () => {
  const app = boot();
  try {
    await app.start('s1');
    const created = await app.tool('evolve_skill_save').execute(
      { name: 'stale-candidate', description: 'd', whenToUse: '', content: '1. a\n1. a\n1. a\n1. a' },
      app.exec('s1'),
    );
    await app.tool('evolve_review').execute({ action: 'approve', id: created.proposalId }, app.exec('s1'));
    const provider = app.providers[0];
    assert.equal((await provider.list({ cwd: ROOT })).length, 1);

    // Skill audit flags it; the review proposal archives it.
    const reviews = app.engine.handlers.skill_audit;
    assert.equal(typeof reviews, 'function');
    await reviews({ kind: 'skill_audit', payload: {} }, { now: Date.now() });
    const queue = await app.tool('evolve_review').execute({ action: 'list' }, app.exec('s1'));
    const review = queue.queue.find((row) => row.kind === 'skill_review');
    assert.ok(review, 'audit raised a review proposal');
    await app.tool('evolve_review').execute({ action: 'approve', id: review.id }, app.exec('s1'));

    assert.equal(app.engine.db.get('SELECT status FROM skill WHERE name = ?', 'stale-candidate').status, 'stale');
    assert.equal((await provider.list({ cwd: ROOT })).length, 1, 'stale skills still load');

    const archive = await app.tool('evolve_propose').execute({ kind: 'skill_delete', id: 'stale-candidate', reason: '过时' }, app.exec('s1'));
    await app.tool('evolve_review').execute({ action: 'approve', id: archive.proposalId }, app.exec('s1'));
    assert.equal(app.engine.db.get('SELECT status FROM skill WHERE name = ?', 'stale-candidate').status, 'archived');
    assert.equal((await provider.list({ cwd: ROOT })).length, 0, 'archived skills leave the catalog');
  } finally {
    await app.close();
  }
});

test('scenario: a pinned skill survives automation and refuses deletion', async () => {
  const app = boot();
  try {
    await app.start('s1');
    const created = await app.tool('evolve_skill_save').execute(
      { name: 'pinned-by-user', description: 'd', content: '# keep me' },
      app.exec('s1'),
    );
    await app.tool('evolve_review').execute({ action: 'approve', id: created.proposalId }, app.exec('s1'));
    app.engine.db.run('UPDATE skill SET pinned = 1 WHERE name = ?', 'pinned-by-user');

    const del = await app.tool('evolve_propose').execute({ kind: 'skill_delete', id: 'pinned-by-user' }, app.exec('s1'));
    await assert.rejects(
      () => app.tool('evolve_review').execute({ action: 'approve', id: del.proposalId }, app.exec('s1')),
      /pinned/,
    );
    const skill = app.engine.db.get('SELECT * FROM skill WHERE name = ?', 'pinned-by-user');
    assert.equal(skill.status, 'active');
    assert.equal(skill.pinned, 1);
    const proposal = app.engine.db.get('SELECT * FROM proposal WHERE id = ?', del.proposalId);
    assert.equal(proposal.status, 'pending', 'the refusal returns the proposal to the queue');
  } finally {
    await app.close();
  }
});

test('scenario: a memory written in one session loads in the next', async () => {
  const app = boot();
  try {
    await app.start('s1');
    const write = await app.tool('evolve_remember').execute(
      { kind: 'procedure', title: '发布前必跑的三个检查', body: '1. typecheck 2. test 3. smoke' },
      app.exec('s1'),
    );
    assert.equal(write.action, 'created');
    await app.start('s2');
    const injected = app.sections.get('evolve-memory').text();
    assert.match(injected, /发布前必跑的三个检查/);
    const recalled = await app.tool('evolve_recall').execute({ query: '发布前检查' }, app.exec('s2'));
    assert.equal(recalled.count, 1);
  } finally {
    await app.close();
  }
});

test('scenario: two devices diverge, conflict is recorded, resolved and rolled back', async () => {
  // Two independent databases; only the export directory is shared.
  const shared = mkdtempSync(join(tmpdir(), 'evolve-scn-sync-'));
  const storeDir = join(shared, 'remote-store');
  const syncConfig = { sync: { enabled: true, backend: 'dir', path: storeDir } };
  const a = boot({ dataDir: join(shared, 'device-a'), config: syncConfig });
  const b = boot({ dataDir: join(shared, 'device-b'), config: syncConfig });
  try {
    await a.start('a1');
    await b.start('b1');
    const write = await a.tool('evolve_remember').execute({ title: '共享部署端口', body: '8188' }, a.exec('a1'));
    await a.tool('evolve_sync').execute({ action: 'push' }, a.exec('a1'));
    await b.tool('evolve_sync').execute({ action: 'pull' }, b.exec('b1'));
    assert.equal(b.engine.db.get('SELECT body FROM memory WHERE id = ?', write.memoryId).body, '8188');

    // Both sides change the same row to the same version: a real conflict.
    const updateA = await a.tool('evolve_propose').execute(
      { kind: 'memory_update', id: write.memoryId, body: 'A 改成 9000' },
      a.exec('a1'),
    );
    await a.tool('evolve_review').execute({ action: 'approve', id: updateA.proposalId }, a.exec('a1'));
    const updateB = await b.tool('evolve_propose').execute(
      { kind: 'memory_update', id: write.memoryId, body: 'B 改成 9100' },
      b.exec('b1'),
    );
    await b.tool('evolve_review').execute({ action: 'approve', id: updateB.proposalId }, b.exec('b1'));

    await b.tool('evolve_sync').execute({ action: 'push' }, b.exec('b1'));
    const pulled = await a.tool('evolve_sync').execute({ action: 'pull' }, a.exec('a1'));
    assert.equal(pulled.imported.conflicts, 1);
    assert.equal(a.engine.db.get('SELECT body FROM memory WHERE id = ?', write.memoryId).body, 'A 改成 9000');

    const status = await a.tool('evolve_sync').execute({ action: 'status' }, a.exec('a1'));
    assert.equal(status.openConflicts, 1);
    const resolved = await a.tool('evolve_sync').execute({ action: 'resolve', id: status.conflicts[0].id, take: 'remote' }, a.exec('a1'));
    assert.equal(resolved.conflict.status, 'resolved-remote');
    assert.equal(a.engine.db.get('SELECT body FROM memory WHERE id = ?', write.memoryId).body, 'B 改成 9100');

    const rolled = await a.tool('evolve_sync').execute({ action: 'rollback' }, a.exec('a1'));
    assert.equal(rolled.ok, true);
    assert.equal(a.engine.db.get('SELECT body FROM memory WHERE id = ?', write.memoryId).body, 'A 改成 9000', 'rollback restores the pre-pull snapshot');
  } finally {
    await a.close({ keepData: true });
    await b.close({ keepData: true });
    rmSync(shared, { recursive: true, force: true });
  }
});

test('scenario: everything survives a cold restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evolve-scn-cold-'));
  const first = boot({ dataDir: dir });
  try {
    await first.start('s1');
    await first.tool('evolve_remember').execute({ kind: 'decision', title: '冷重启验证记忆', body: '重启后仍应命中' }, first.exec('s1'));
    const created = await first.tool('evolve_skill_save').execute(
      { name: 'cold-restart-skill', description: 'd', content: '# v1' },
      first.exec('s1'),
    );
    await first.tool('evolve_review').execute({ action: 'approve', id: created.proposalId }, first.exec('s1'));
  } finally {
    await first.close({ keepData: true });
  }

  const second = boot({ dataDir: dir });
  try {
    await second.start('s2');
    const recall = await second.tool('evolve_recall').execute({ query: '冷重启验证' }, second.exec('s2'));
    assert.equal(recall.count, 1);
    const skill = await second.tool('evolve_skill_read').execute({ name: 'cold-restart-skill' }, second.exec('s2'));
    assert.equal(skill.currentVersion, 1);
    const status = await second.tool('evolve_status').execute({}, second.exec('s2'));
    assert.ok(status.counts.audit_rows >= 2, 'audit survives');
    assert.equal(status.counts.skills, 1);
  } finally {
    await second.close();
  }
});
