import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeEngine, ROOT } from '../helpers.js';
import { ensureProject, remember, getMemory } from '../../src/memory.js';
import { saveSkill } from '../../src/skills.js';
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

test('panel: the aux mode switch is writable through the settings whitelist', () => {
  assert.deepEqual(sanitizeConfigPatch({ 'auxModel.mode': 'host' }), { auxModel: { mode: 'host' } });
  assert.deepEqual(sanitizeConfigPatch({ 'auxModel.mode': 'custom' }), { auxModel: { mode: 'custom' } });
  assert.deepEqual(sanitizeConfigPatch({ 'auxModel.mode': 'agnes' }), { auxModel: { mode: 'agnes' } });
  assert.equal(sanitizeConfigPatch({ 'auxModel.mode': 'bogus' }), null, 'an unknown mode is dropped');
  assert.equal(sanitizeConfigPatch({ 'auxModel.mode': '' }), null, 'an empty mode is dropped');
});

test('panel: native skill discovery switch is writable through the settings whitelist', () => {
  assert.deepEqual(sanitizeConfigPatch({ 'nativeSkills.enabled': false }), {
    nativeSkills: { enabled: false },
  });
  assert.equal(sanitizeConfigPatch({ 'nativeSkills.enabled': 'no' }), null);
});

test('panel: state lists DSH-installed skills as read-only metadata', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-native-panel-'));
  const dir = path.join(tmp, 'skills', 'demo-native');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    '---\nname: demo-native\ndescription: Demo native skill\nversion: 2.3.0\n---\n\n# Demo\n',
  );
  try {
    const { engine } = makeEngine();
    const state = panelState({
      db: engine.db,
      cfg: engine.cfg,
      engine,
      env: { DSH_HOME: tmp },
      home: tmp,
    });
    assert.equal(state.nativeSkills.length, 1);
    assert.equal(state.nativeSkills[0].name, 'demo-native');
    assert.equal(state.nativeSkills[0].version, '2.3.0');
    assert.equal(state.nativeSkills[0].origin, 'dsh-home');
    assert.equal(state.nativeSkills[0].content, undefined, 'SKILL.md body must not ship in the snapshot');
    engine.db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('panel: import-native-skill creates a version, then refuses an unchanged re-import', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-native-import-'));
  const dir = path.join(tmp, 'skills', 'demo-native');
  fs.mkdirSync(dir, { recursive: true });
  const body = '---\nname: demo-native\ndescription: Demo native skill\nversion: 2.3.0\n---\n\n# Demo\n';
  fs.writeFileSync(path.join(dir, 'SKILL.md'), body);
  try {
    const { engine } = makeEngine();
    const options = {
      db: engine.db,
      cfg: engine.cfg,
      engine,
      tokenizer: engine.tokenizer,
      env: { DSH_HOME: tmp },
      home: tmp,
    };
    const imported = runPanelAction({ ...options, body: { action: 'import-native-skill', name: 'demo-native' } });
    assert.equal(imported.ok, true);
    assert.equal(imported.imported.action, 'created');
    assert.equal(imported.imported.version, 1);

    const again = runPanelAction({ ...options, body: { action: 'import-native-skill', name: 'demo-native' } });
    assert.equal(again.ok, false);
    assert.match(again.error, /无需更新/);

    fs.writeFileSync(path.join(dir, 'SKILL.md'), `${body}\nNew step.\n`);
    const updated = runPanelAction({ ...options, body: { action: 'import-native-skill', name: 'demo-native' } });
    assert.equal(updated.ok, true);
    assert.equal(updated.imported.action, 'updated');
    assert.equal(updated.imported.version, 2);
    engine.db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('panel: delete-memory needs a typed confirmation and physically purges the row', () => {
  const { engine } = makeEngine();
  seed(engine);
  const memory = engine.db.get("SELECT id FROM memory WHERE title = '测试记忆'");
  const options = {
    db: engine.db,
    cfg: engine.cfg,
    engine,
    tokenizer: engine.tokenizer,
    clock: () => 1_700_000_500_000,
  };
  const missing = runPanelAction({ ...options, body: { action: 'delete-memory', id: memory.id } });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /DELETE/);
  assert.ok(getMemory(engine.db, memory.id));

  const done = runPanelAction({
    ...options,
    body: { action: 'delete-memory', id: memory.id, confirm: 'DELETE' },
  });
  assert.equal(done.ok, true);
  assert.equal(done.purged.kind, 'memory');
  assert.ok(!getMemory(engine.db, memory.id), 'the row must be physically gone');
  assert.equal(engine.db.get("SELECT status FROM proposal WHERE kind = 'physical_delete'").status, 'applied');
  engine.db.close();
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

test('panel: installPanelRoutes does not throw when ctx.webServer getter forbids un-injected property access', () => {
  const { engine } = makeEngine();
  const routes = [];
  const webServer = {
    register(route) {
      routes.push(route.path);
      return () => {};
    },
  };
  const ctx = {
    effect(fn) {
      fn();
      return () => {};
    },
    get(name) {
      return name === 'webServer' ? webServer : undefined;
    },
    get webServer() {
      throw new Error('cannot get property "webServer" without inject');
    },
  };
  const service = (target, name) => {
    try {
      const value = target?.[name];
      if (value !== undefined) return value;
    } catch {
      /* forbidden property access */
    }
    return target?.get?.(name);
  };
  const mounted = installPanelRoutes({ ctx, engine, service });
  assert.equal(mounted, true);
  assert.deepEqual(routes.sort(), [ROUTES.action, ROUTES.config, ROUTES.state].sort());
  engine.db.close();
});

test('panel: search-memories, pin/unpin, restore-memory, get-skill and audit work end to end', () => {
  const { engine } = makeEngine();
  seed(engine);
  const mem = engine.db.get("SELECT id FROM memory WHERE title = '测试记忆'");

  // Pin & unpin memory
  const pinned = runPanelAction({
    db: engine.db,
    cfg: engine.cfg,
    engine,
    tokenizer: engine.tokenizer,
    body: { action: 'pin-memory', id: mem.id },
  });
  assert.equal(pinned.ok, true);
  assert.equal(pinned.state.memories[0].pinned, true);
  assert.ok(pinned.state.memories[0].body.includes('面板测试'));
  assert.ok(Array.isArray(pinned.state.audit) && pinned.state.audit.length >= 1);

  // Archive then search archived & restore
  runPanelAction({ db: engine.db, cfg: engine.cfg, engine, tokenizer: engine.tokenizer, body: { action: 'archive-memory', id: mem.id } });
  const searched = runPanelAction({
    db: engine.db,
    cfg: engine.cfg,
    engine,
    tokenizer: engine.tokenizer,
    body: { action: 'search-memories', query: '面板测试', status: 'archived' },
  });
  assert.equal(searched.ok, true);
  assert.equal(searched.memories.length, 1);
  assert.equal(searched.memories[0].status, 'archived');

  const restored = runPanelAction({ db: engine.db, cfg: engine.cfg, engine, tokenizer: engine.tokenizer, body: { action: 'restore-memory', id: mem.id } });
  assert.equal(restored.ok, true);
  assert.equal(getMemory(engine.db, mem.id).status, 'active');

  // Create a skill with 2 versions, inspect via get-skill and pin-skill
  saveSkill(engine.db, engine.cfg, { name: 'demo-skill', description: 'v1 desc', content: '# v1', actor: 'user', now: 100 });
  saveSkill(engine.db, engine.cfg, { name: 'demo-skill', description: 'v2 desc', content: '# v2', actor: 'user', now: 200 });
  const detail = runPanelAction({
    db: engine.db,
    cfg: engine.cfg,
    engine,
    tokenizer: engine.tokenizer,
    body: { action: 'get-skill', name: 'demo-skill', version: 1 },
  });
  assert.equal(detail.ok, true);
  assert.equal(detail.skill.content, '# v1');
  assert.equal(detail.skill.versions.length, 2);

  const pinnedSkill = runPanelAction({
    db: engine.db,
    cfg: engine.cfg,
    engine,
    tokenizer: engine.tokenizer,
    body: { action: 'pin-skill', name: 'demo-skill' },
  });
  assert.equal(pinnedSkill.ok, true);
  assert.equal(pinnedSkill.state.skills[0].pinned, true);
  assert.deepEqual(pinnedSkill.state.skills[0].versions, [1, 2]);
  engine.db.close();
});

test('panel: delete-skill archives via high-risk proposal, keeps audit and respects pin protection', () => {
  const { engine } = makeEngine();
  saveSkill(engine.db, engine.cfg, { name: 'demo-skill', description: 'd', content: '# v1', actor: 'user', now: 100 });
  const options = {
    db: engine.db,
    cfg: engine.cfg,
    engine,
    tokenizer: engine.tokenizer,
    clock: () => 1_700_000_500_000,
  };
  runPanelAction({ ...options, body: { action: 'pin-skill', name: 'demo-skill' } });
  const pinned = runPanelAction({ ...options, body: { action: 'delete-skill', name: 'demo-skill' } });
  assert.equal(pinned.ok, false);
  assert.match(pinned.error, /固定/);
  runPanelAction({ ...options, body: { action: 'unpin-skill', name: 'demo-skill' } });

  const done = runPanelAction({ ...options, body: { action: 'delete-skill', name: 'demo-skill' } });
  assert.equal(done.ok, true);
  assert.equal(done.state.skills.length, 0);
  const proposal = engine.db.get("SELECT id, kind, risk, status FROM proposal WHERE kind = 'skill_delete'");
  assert.equal(proposal.risk, 'high');
  assert.equal(proposal.status, 'applied');
  assert.equal(engine.db.get("SELECT status FROM skill WHERE name = 'demo-skill'").status, 'archived');

  const rollback = runPanelAction({ ...options, body: { action: 'rollback-proposal', id: proposal.id } });
  assert.equal(rollback.ok, true);
  assert.equal(engine.db.get("SELECT status FROM skill WHERE name = 'demo-skill'").status, 'active');
  engine.db.close();
});

test('panel: delete-memory accepts trimmed lowercase delete and purge-archived-memories clears only archived rows', () => {
  const { engine } = makeEngine();
  const project = seed(engine);
  remember(engine.db, engine.tokenizer, engine.cfg, {
    projectId: project.id,
    kind: 'fact',
    title: '归档待删一',
    body: '第一条已归档记忆',
    now: 100,
  });
  remember(engine.db, engine.tokenizer, engine.cfg, {
    projectId: project.id,
    kind: 'fact',
    title: '归档待删二',
    body: '第二条已归档记忆',
    now: 200,
  });
  const m1 = engine.db.get("SELECT id FROM memory WHERE title = '归档待删一'");
  const m2 = engine.db.get("SELECT id FROM memory WHERE title = '归档待删二'");
  runPanelAction({ db: engine.db, cfg: engine.cfg, engine, tokenizer: engine.tokenizer, body: { action: 'archive-memory', id: m1.id } });
  runPanelAction({ db: engine.db, cfg: engine.cfg, engine, tokenizer: engine.tokenizer, body: { action: 'archive-memory', id: m2.id } });

  const stateBefore = panelState({ db: engine.db, cfg: engine.cfg, engine });
  assert.equal(stateBefore.counts.memories_archived, 2);

  // Single delete with trimmed lowercase confirm
  const single = runPanelAction({
    db: engine.db,
    cfg: engine.cfg,
    engine,
    tokenizer: engine.tokenizer,
    body: { action: 'delete-memory', id: m1.id, confirm: '  delete  ' },
  });
  assert.equal(single.ok, true);
  assert.equal(getMemory(engine.db, m1.id), undefined);
  assert.equal(single.state.counts.memories_archived, 1);

  // Batch purge remaining archived memories without touching active ones
  const batch = runPanelAction({
    db: engine.db,
    cfg: engine.cfg,
    engine,
    tokenizer: engine.tokenizer,
    body: { action: 'purge-archived-memories', confirm: 'delete' },
  });
  assert.equal(batch.ok, true);
  assert.equal(batch.purgedCount, 1);
  assert.equal(batch.state.counts.memories_archived, 0);
  assert.equal(batch.state.counts.memories_active, 1);
  engine.db.close();
});
