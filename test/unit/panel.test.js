import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEngine, ROOT } from '../helpers.js';
import { ensureProject, remember, getMemory } from '../../src/memory.js';
import { createProposal } from '../../src/proposal.js';
import { sanitizeConfigPatch, panelState, runPanelAction, savePanelConfig, installPanelRoutes, ROUTES } from '../../src/panel.js';

function seed(engine) {
  const project = ensureProject(engine.db, ROOT, { now: 1_700_000_000_000 });
  remember(engine.db, engine.tokenizer, engine.cfg, {
    projectId: project.id,
    kind: 'pitfall',
    title: '测试记忆',
    body: '一条用于面板测试的记忆',
    now: 1_700_000_000_000,
  });
  return project;
}

test('panel: config patches are type-checked, clamped, and unknown keys dropped', () => {
  const patch = sanitizeConfigPatch({
    'recall.enabled': false,
    'inject.budgetChars': '4000',
    'scheduler.interval_minutes': 0, // clamped up to 1
    'auxModel.rpm': 999, // clamped down to 120
    'approval.mode': 'tiered',
    'approval.lowRiskAuto': 'yes', // wrong type, dropped
    'nonsense.key': true, // not in the whitelist
  });
  assert.deepEqual(patch, {
    recall: { enabled: false },
    inject: { budgetChars: 4000 },
    scheduler: { interval_minutes: 1 },
    auxModel: { rpm: 120 },
    approval: { mode: 'tiered' },
  });
  assert.equal(sanitizeConfigPatch({}), null);
  assert.equal(sanitizeConfigPatch(null), null);
  assert.equal(sanitizeConfigPatch({ 'approval.mode': 'bogus' }), null);
});

test('panel: the composer dock switch is writable through the settings whitelist', () => {
  assert.deepEqual(sanitizeConfigPatch({ 'composer.dockEnabled': false }), {
    composer: { dockEnabled: false },
  });
  assert.deepEqual(sanitizeConfigPatch({ 'composer.dockEnabled': true }), {
    composer: { dockEnabled: true },
  });
  assert.equal(sanitizeConfigPatch({ 'composer.dockEnabled': 'yes' }), null, 'wrong type is dropped');
});

test('panel: state carries counts, queue, skills, memories and effective config', () => {
  const { engine } = makeEngine();
  const project = seed(engine);
  createProposal(engine.db, engine.cfg, {
    kind: 'memory_write',
    projectId: project.id,
    payload: { kind: 'pitfall', title: '待批写入', body: '内容' },
    origin: 'reflection',
    now: 1_700_000_000_000,
  });
  const state = panelState({ db: engine.db, cfg: engine.cfg, engine, clock: () => 1_700_000_100_000 });
  assert.equal(state.ok, true);
  assert.equal(state.counts.memories, 1);
  assert.equal(state.counts.pending, 1);
  assert.equal(state.counts.projects, 1);
  assert.equal(state.proposals.length, 1);
  assert.equal(state.proposals[0].kind, 'memory_write');
  assert.equal(state.memories[0].title, '测试记忆');
  assert.equal(state.config['approval.mode'], 'tiered');
  assert.equal(state.config['inject.budgetChars'], engine.cfg.inject.budgetChars);
  assert.equal(state.tokenizer.kind, 'bigram');
  assert.equal(state.scheduler.intervalMinutes, engine.cfg.scheduler.interval_minutes);
});

test('panel: approve applies a pending proposal and answers with fresh state', () => {
  const { engine } = makeEngine();
  const project = seed(engine);
  const created = createProposal(engine.db, engine.cfg, {
    kind: 'memory_write',
    projectId: project.id,
    payload: { kind: 'pitfall', title: '点批准就落库', body: '内容' },
    origin: 'reflection',
    now: 1_700_000_000_000,
  });
  assert.equal(created.path, 'ask');
  const result = runPanelAction({
    db: engine.db,
    cfg: engine.cfg,
    engine,
    tokenizer: engine.tokenizer,
    clock: () => 1_700_000_200_000,
    body: { action: 'approve', index: 1 },
  });
  assert.equal(result.ok, true);
  assert.equal(result.state.counts.memories, 2);
  assert.equal(result.state.counts.pending, 0);
});

test('panel: reject leaves the store untouched', () => {
  const { engine } = makeEngine();
  const project = seed(engine);
  const created = createProposal(engine.db, engine.cfg, {
    kind: 'memory_write',
    projectId: project.id,
    payload: { kind: 'fact', title: '不要这条', body: '内容' },
    origin: 'reflection',
    now: 1_700_000_000_000,
  });
  const result = runPanelAction({
    db: engine.db,
    cfg: engine.cfg,
    engine,
    tokenizer: engine.tokenizer,
    clock: () => 1_700_000_200_000,
    body: { action: 'reject', id: created.proposal.id },
  });
  assert.equal(result.ok, true);
  assert.equal(result.state.counts.memories, 1);
  assert.equal(result.state.counts.pending, 0);
  assert.equal(engine.db.get('SELECT status FROM proposal WHERE id = ?', created.proposal.id).status, 'rejected');
});

test('panel: archive-memory moves a memory out of recall; unknown actions answer an error', () => {
  const { engine } = makeEngine();
  seed(engine);
  const memory = engine.db.get("SELECT id FROM memory WHERE title = '测试记忆'");
  const archived = runPanelAction({
    db: engine.db,
    cfg: engine.cfg,
    engine,
    tokenizer: engine.tokenizer,
    clock: () => 1_700_000_300_000,
    body: { action: 'archive-memory', id: memory.id },
  });
  assert.equal(archived.ok, true);
  assert.equal(archived.state.counts.memories_active, 0);
  assert.equal(getMemory(engine.db, memory.id).status, 'archived');

  const unknown = runPanelAction({ db: engine.db, cfg: engine.cfg, engine, tokenizer: engine.tokenizer, body: { action: 'nuke' } });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /未知操作/);
});

test('panel: rollback-proposal undoes the most recent applied change', () => {
  const { engine } = makeEngine({ config: { approval: { lowRiskAuto: true } } });
  const project = seed(engine);
  createProposal(engine.db, engine.cfg, {
    kind: 'memory_archive',
    projectId: project.id,
    targetKind: 'memory',
    targetId: engine.db.get("SELECT id FROM memory WHERE title = '测试记忆'").id,
    payload: { id: engine.db.get("SELECT id FROM memory WHERE title = '测试记忆'").id, reason: 'panel test' },
    origin: 'model',
    now: 1_700_000_000_000,
  });
  assert.equal(engine.db.get("SELECT status FROM proposal WHERE kind = 'memory_archive'").status, 'applied');
  assert.equal(engine.db.get("SELECT status FROM memory WHERE title = '测试记忆'").status, 'archived');
  const result = runPanelAction({
    db: engine.db,
    cfg: engine.cfg,
    engine,
    tokenizer: engine.tokenizer,
    clock: () => 1_700_000_400_000,
    body: { action: 'rollback-proposal', index: 1 },
  });
  assert.equal(result.ok, true);
  assert.equal(engine.db.get("SELECT status FROM memory WHERE title = '测试记忆'").status, 'active');
});

test('panel: saving settings goes through the profile config editor', async () => {
  const calls = [];
  const ctx = {
    fiber: { entry: { id: 'evolve-ultimate' } },
  };
  const service = (target, name) =>
    name === 'configEditor'
      ? {
          async edit(entry, transform) {
            calls.push({ entry, config: transform({ approval: { mode: 'tiered', lowRiskAuto: false } }) });
          },
        }
      : undefined;
  const result = await savePanelConfig({
    ctx,
    service,
    values: { 'approval.lowRiskAuto': true, 'scheduler.interval_minutes': 30 },
  });
  assert.equal(result.ok, true);
  assert.equal(result.restart, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].config.approval, { mode: 'tiered', lowRiskAuto: true });
  assert.equal(calls[0].config.scheduler.interval_minutes, 30);

  const missing = await savePanelConfig({ ctx, service: () => undefined, values: { 'recall.enabled': true } });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /配置编辑器/);
});

test('panel: routes mount on the Host web server and answer JSON', async () => {
  const { engine } = makeEngine();
  seed(engine);
  const routes = new Map();
  const ctx = {
    effect(fn) {
      fn();
      return () => {};
    },
    get() {
      return undefined;
    },
    webServer: {
      register({ path, handler }) {
        routes.set(path, handler);
        return () => {};
      },
    },
  };
  const mounted = installPanelRoutes({ ctx, engine, service: (target, name) => target?.[name] });
  assert.equal(mounted, true);
  assert.deepEqual([...routes.keys()].sort(), [ROUTES.action, ROUTES.config, ROUTES.state].sort());

  const res = { statusCode: 0, setHeader() {}, end(body) { this.body = body; } };
  await routes.get(ROUTES.state)({ method: 'GET' }, res);
  const payload = JSON.parse(res.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.counts.memories, 1);

  const actionRes = { statusCode: 0, setHeader() {}, end(body) { this.body = body; } };
  await routes.get(ROUTES.action)(
    { method: 'POST', on(event, fn) { if (event === 'end') fn(); } },
    actionRes,
  );
  // An empty body is valid JSON ({}), so the answer is the unknown-action error.
  assert.equal(JSON.parse(actionRes.body).ok, false);
});
