import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * The client half is a browser script that registers itself through
 * `window.__ModuleLoader__`. The module body runs once, so we capture that
 * registration at import time and exercise its contract with a React shim:
 * three slots (settings page, bundle config page, composer dock), and the
 * dock writes only through `inputActions.setDraft`.
 */
const captured = [];
globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      captured.push(definition);
    },
  },
};
await import('../../client.js');

const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: (value) => ({ current: value }),
};
const requireFn = (name) => {
  if (name === 'react') return React;
  throw new Error(`unexpected require: ${name}`);
};

function mount() {
  const registrations = [];
  const ctx = {
    slots: {
      inject(key, callback) {
        ctx.injected = key;
        callback();
        return () => {};
      },
      register(options, component) {
        registrations.push({ options, component });
        return () => {};
      },
    },
  };
  const module = captured[0].factory(requireFn);
  assert.deepEqual(module.inject, ['slots']);
  module.apply(ctx);
  return { ctx, registrations };
}

function find(registrations, name) {
  return registrations.find((entry) => entry.options.name === name);
}

test('client: the module registers the settings page, the bundle page and the dock', () => {
  assert.equal(captured.length, 1);
  assert.equal(captured[0].id, 'dsh-evolve-ultimate');
  const { registrations } = mount();
  assert.equal(registrations.length, 3);

  const section = find(registrations, 'settings.section');
  assert.ok(section, 'settings.section is registered');
  assert.equal(section.options.id, 'evolve');
  assert.equal(section.options.label, 'Evolve');
  assert.equal(typeof section.component, 'function');

  const bundle = find(registrations, 'plugins.bundle.config');
  assert.ok(bundle, 'plugins.bundle.config is registered');
  assert.equal(bundle.options.key, 'dsh-evolve-ultimate');
  assert.equal(bundle.component, section.component, 'both pages render the same panel');

  const dock = find(registrations, 'conversation.composer.dock');
  assert.ok(dock, 'the composer dock is still registered');
  assert.equal(dock.options.id, 'evolve-approval');
});

test('client: without inputActions the dock renders nothing', () => {
  const { registrations } = mount();
  const Component = find(registrations, 'conversation.composer.dock').component;
  assert.equal(Component({}), null);
  assert.equal(Component({ inputActions: {} }), null);
});

test('client: chips write /evolve lines through the official draft API', () => {
  const { registrations } = mount();
  const Component = find(registrations, 'conversation.composer.dock').component;
  const drafts = [];
  const tree = Component({ inputActions: { setDraft: (text) => drafts.push(text) } });
  assert.ok(tree, 'renders an element when the API exists');
  const buttons = tree.children.filter((child) => child && child.type === 'button');
  assert.equal(buttons.length, 5);
  assert.deepEqual(
    buttons.map((button) => button.props.title),
    ['/evolve', '/evolve 1', '/evolve 2', '/evolve reject 1', '/evolve status'],
  );
  for (const button of buttons) button.props.onClick();
  assert.deepEqual(drafts, ['/evolve', '/evolve 1', '/evolve 2', '/evolve reject 1', '/evolve status']);
});

test('client: a throwing draft API is contained', () => {
  const { registrations } = mount();
  const Component = find(registrations, 'conversation.composer.dock').component;
  const tree = Component({
    inputActions: {
      setDraft() {
        throw new Error('composer busy');
      },
    },
  });
  const button = tree.children.find((child) => child && child.type === 'button');
  assert.doesNotThrow(() => button.props.onClick());
});

test('client: the composer dock hides when composer.dockEnabled is false', async () => {
  const { registrations } = mount();
  const Dock = find(registrations, 'conversation.composer.dock').component;
  const originalUseState = React.useState;
  const originalUseEffect = React.useEffect;
  const originalFetch = globalThis.fetch;
  let dockEnabled = true;
  React.useState = () => [dockEnabled, (next) => { dockEnabled = next; }];
  React.useEffect = (effect) => { effect(); };
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ ok: true, config: { 'composer.dockEnabled': false } }),
  });
  try {
    const props = { inputActions: { setDraft() {} } };
    assert.ok(Dock(props), 'visible before the snapshot arrives');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(Dock(props), null, 'hidden after the snapshot opts out');
  } finally {
    React.useState = originalUseState;
    React.useEffect = originalUseEffect;
    if (originalFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = originalFetch;
  }
});

test('client: visibleSettingsFields shows only the fields each aux mode needs', () => {
  const module = captured[0].factory(requireFn);
  const paths = (mode) => module.visibleSettingsFields(mode).map((field) => field.path);
  const agnes = paths('agnes');
  assert.ok(agnes.includes('auxModel.mode'));
  assert.ok(agnes.includes('auxModel.apiKey'));
  assert.ok(agnes.includes('auxModel.agnesNote'));
  assert.ok(!agnes.includes('auxModel.provider'), 'agnes hides provider');
  assert.ok(!agnes.includes('auxModel.model'), 'agnes hides model');
  assert.ok(!agnes.includes('auxModel.apiBase'), 'agnes hides apiBase');
  assert.ok(!agnes.includes('auxModel.apiKeyEnv'), 'agnes hides apiKeyEnv');
  const host = paths('host');
  assert.ok(host.includes('auxModel.hostNote'));
  assert.ok(!host.includes('auxModel.apiKey'), 'host hides the key field');
  assert.ok(!host.includes('auxModel.provider'), 'host hides provider');
  assert.ok(!host.includes('auxModel.apiBase'), 'host hides apiBase');
  const custom = paths('custom');
  for (const path of ['auxModel.provider', 'auxModel.model', 'auxModel.apiBase', 'auxModel.apiKey', 'auxModel.apiKeyEnv']) {
    assert.ok(custom.includes(path), `${path} is shown in custom mode`);
  }
  assert.deepEqual(paths(undefined), agnes, 'a missing mode falls back to agnes');
  assert.deepEqual(paths('bogus'), agnes, 'an unknown mode falls back to agnes');
});

test('client: host mode hides the API fields and disables the aux test button', () => {
  const { registrations } = mount();
  const Panel = find(registrations, 'settings.section').component;
  const originalUseState = React.useState;
  const originalUseEffect = React.useEffect;

  const snapshot = {
    ok: true,
    plugin: { name: 'dsh-evolve-ultimate', version: '2.1.0' },
    dataDir: '/tmp/evolve',
    tokenizer: { kind: 'bigram', reason: 'test' },
    counts: { memories: 0, memories_active: 0, skills: 0, skills_active: 0, pending: 0, audit_rows: 0, projects: 0, applied: 0, openConflicts: 0 },
    ledger: {},
    scheduler: { enabled: false, paused: false, intervalMinutes: 45, idleOnly: false, nightWindow: [2, 6], inHeavyWindow: false, lastRun: null, nextRun: null, tasksByStatus: {}, lastRuns: [] },
    sync: { enabled: false, backend: 'none', conflictPolicy: 'version-first', dir: null, state: null, conflicts: [] },
    proposals: [],
    skills: [],
    nativeSkills: [],
    memories: [],
    audit: [],
    config: { 'auxModel.mode': 'host', 'auxModel.enabled': true },
    now: Date.now(),
  };

  // The shim stores children outside props, so pass them through the way
  // React does; otherwise Field/SectionHead children never render.
  function renderNode(node) {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(renderNode);
    if (typeof node.type === 'function') {
      const fnName = node.type.name;
      let hookIdx = 0;
      React.useState = (initial) => {
        const idx = hookIdx++;
        if (fnName === 'usePanel' && idx === 0) return [snapshot, () => {}];
        if (fnName === 'EvolveSettings') {
          if (idx === 0) return [snapshot, () => {}];
          if (idx === 6) return ['advanced', () => {}];
        }
        return [initial, () => {}];
      };
      return renderNode(node.type({ ...node.props, children: node.children }));
    }
    return { ...node, children: (node.children || []).map(renderNode) };
  }

  function findButton(node, label) {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findButton(child, label);
        if (found) return found;
      }
      return null;
    }
    if (node.type === 'button' && node.children?.includes(label)) return node;
    return findButton(node.children, label);
  }

  function findLabel(node, label) {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findLabel(child, label);
        if (found) return found;
      }
      return null;
    }
    // A field label renders as a span whose only child is the label text;
    // hint sentences that merely mention the key do not count.
    if (node.type === 'span' && Array.isArray(node.children) && node.children.length === 1 && node.children[0] === label) return node;
    return findLabel(node.children, label);
  }

  React.useEffect = () => {};
  try {
    const rendered = renderNode({ type: Panel, props: {}, children: [] });
    const text = JSON.stringify(rendered);
    assert.match(text, /DSH 宿主当前主模型/);
    assert.equal(findLabel(rendered, 'API Key'), null, 'host mode hides the API Key field');
    assert.match(text, /测试精读模型连接/);
    assert.match(text, /无自定义 API 可测试/);
    const testButton = findButton(rendered, '测试精读模型连接');
    assert.ok(testButton, 'the aux test button renders');
    assert.equal(testButton.props.disabled, true, 'host mode disables the aux test button');
  } finally {
    React.useState = originalUseState;
    React.useEffect = originalUseEffect;
  }
});

test('client: the dock idles as a floating ball with nothing pending', () => {
  const { registrations } = mount();
  const Dock = find(registrations, 'conversation.composer.dock').component;
  const originalUseState = React.useState;
  const originalUseEffect = React.useEffect;
  const snapshot = {
    ok: true,
    proposals: [],
    reminders: { total: 0, overdueCount: 0, escalated: false },
    config: { 'composer.dockEnabled': true, 'reminders.enabled': true, 'reminders.dockPollSeconds': 60 },
  };
  // Dock hook order: dockEnabled, snapshot, loaded, showCommands, collapsed,
  // confirmId, busyId, pollSeconds, ball (then the theme hook's own state).
  const states = [true, snapshot, true, false, false, null, null, 60, { x: 330, y: 400, size: 44 }];
  let hookIdx = 0;
  React.useState = (initial) => {
    const value = hookIdx < states.length ? states[hookIdx] : initial;
    hookIdx += 1;
    return [value, () => {}];
  };
  React.useEffect = () => {};
  try {
    const tree = Dock({ inputActions: { setDraft() {} } });
    assert.ok(tree, 'renders the ball');
    const wrap = (tree.children || []).find((child) => child && child.type === 'div');
    assert.ok(wrap, 'the ball sits in a positioned wrapper');
    assert.equal(wrap.props.style.position, 'fixed');
    assert.equal(wrap.props.style.left, 330, 'saved x is used');
    assert.equal(wrap.props.style.top, 400, 'saved y is used');
    assert.equal(wrap.props.style.width, 44);
    assert.equal(wrap.props.style.height, 44);
    const ball = (wrap.children || []).find((child) => child && child.type === 'button');
    assert.ok(ball, 'the ball is a button');
    assert.equal(ball.children[0], 'E');
    assert.equal(ball.props.style.borderRadius, '50%');
    assert.equal(typeof ball.props.onPointerDown, 'function', 'the ball can be dragged');
    const grip = (wrap.children || []).find((child) => child && child.props?.['aria-label'] === '调整悬浮球大小');
    assert.ok(grip, 'the resize grip renders');
    assert.equal(typeof grip.props.onPointerDown, 'function', 'the grip starts a resize drag');
  } finally {
    React.useState = originalUseState;
    React.useEffect = originalUseEffect;
  }
});

test('client: the dock ball falls back to the right edge, centred, with no saved spot', () => {
  const { registrations } = mount();
  const Dock = find(registrations, 'conversation.composer.dock').component;
  const originalUseState = React.useState;
  const originalUseEffect = React.useEffect;
  const snapshot = {
    ok: true,
    proposals: [],
    reminders: { total: 0, overdueCount: 0, escalated: false },
    config: { 'composer.dockEnabled': true, 'reminders.enabled': true, 'reminders.dockPollSeconds': 60 },
  };
  const states = [true, snapshot, true, false, false, null, null, 60, { x: null, y: null, size: 44 }];
  let hookIdx = 0;
  React.useState = (initial) => {
    const value = hookIdx < states.length ? states[hookIdx] : initial;
    hookIdx += 1;
    return [value, () => {}];
  };
  React.useEffect = () => {};
  try {
    const tree = Dock({ inputActions: { setDraft() {} } });
    const wrap = (tree.children || []).find((child) => child && child.type === 'div');
    assert.ok(wrap, 'the ball wrapper renders');
    assert.equal(wrap.props.style.right, 16, 'default spot hugs the right edge');
    assert.equal(wrap.props.style.top, '50%', 'default spot is vertically centred');
    assert.equal(wrap.props.style.bottom, undefined, 'never parked over the submit button');
  } finally {
    React.useState = originalUseState;
    React.useEffect = originalUseEffect;
  }
});

test('client: the dock command row offers a ball reset', () => {
  const { registrations } = mount();
  const Dock = find(registrations, 'conversation.composer.dock').component;
  const originalUseState = React.useState;
  const originalUseEffect = React.useEffect;
  const snapshot = {
    ok: true,
    proposals: [],
    reminders: { total: 0, overdueCount: 0, escalated: false },
    config: { 'composer.dockEnabled': true, 'reminders.enabled': true, 'reminders.dockPollSeconds': 60 },
  };
  // showCommands open (index 3).
  const states = [true, snapshot, true, true, false, null, null, 60, { x: 330, y: 400, size: 44 }];
  let hookIdx = 0;
  React.useState = (initial) => {
    const value = hookIdx < states.length ? states[hookIdx] : initial;
    hookIdx += 1;
    return [value, () => {}];
  };
  React.useEffect = () => {};
  try {
    const tree = Dock({ inputActions: { setDraft() {} } });
    const text = JSON.stringify(tree);
    assert.match(text, /复位位置/);
    assert.match(text, /收起/);
  } finally {
    React.useState = originalUseState;
    React.useEffect = originalUseEffect;
  }
});

test('client: dock ball geometry helpers clamp, centre and detect drags', () => {
  const module = captured[0].factory(requireFn);
  const ball = module.dockBall;
  assert.ok(ball, 'dockBall helpers are exposed');
  assert.equal(ball.clampBallSize(20), 32, 'below the minimum clamps up');
  assert.equal(ball.clampBallSize(44), 44);
  assert.equal(ball.clampBallSize(100), 72, 'above the maximum clamps down');
  assert.equal(ball.clampBallSize('nope'), 44, 'a non-number falls back to the default');
  assert.deepEqual(ball.clampBallPosition(-10, -5, 44, 390, 844), { x: 0, y: 0 });
  assert.deepEqual(ball.clampBallPosition(999, 999, 44, 390, 844), { x: 346, y: 800 });
  assert.deepEqual(ball.clampBallPosition(100, 200, 44, 390, 844), { x: 100, y: 200 });
  assert.deepEqual(ball.defaultBallPosition(390, 844, 44), { x: 330, y: 400 }, 'right edge, vertically centred');
  assert.equal(ball.dragMoved(3, 0), false, 'under 4px is a tap');
  assert.equal(ball.dragMoved(4, 0), true);
  assert.equal(ball.dragMoved(2, 2), false);
  assert.equal(ball.dragMoved(3, 3), true);
});

test('client: dock ball prefs round-trip through storage and reject bad data', () => {
  const module = captured[0].factory(requireFn);
  const ball = module.dockBall;
  const store = {};
  const originalStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => (key in store ? store[key] : null),
    setItem: (key, value) => {
      store[key] = String(value);
    },
    removeItem: (key) => {
      delete store[key];
    },
  };
  try {
    assert.equal(ball.readBallPrefs(), null, 'nothing saved yet');
    ball.writeBallPrefs({ x: 330, y: 400, size: 44 });
    assert.deepEqual(ball.readBallPrefs(), { x: 330, y: 400, size: 44 });
    ball.writeBallPrefs({ x: 10, y: 20, size: 999 });
    assert.deepEqual(ball.readBallPrefs(), { x: 10, y: 20, size: 72 }, 'oversize clamps on read');
    store[ball.BALL_KEY] = '{not json';
    assert.equal(ball.readBallPrefs(), null, 'corrupt data is ignored');
    store[ball.BALL_KEY] = JSON.stringify({ x: 'far', y: null, size: 44 });
    assert.deepEqual(ball.readBallPrefs(), { x: null, y: null, size: 44 }, 'bad coordinates fall back to the default spot');
  } finally {
    if (originalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = originalStorage;
  }
});

test('client: the dock pops open into approval cards when proposals wait', () => {
  const { registrations } = mount();
  const Dock = find(registrations, 'conversation.composer.dock').component;
  const originalUseState = React.useState;
  const originalUseEffect = React.useEffect;
  const snapshot = {
    ok: true,
    proposals: [{ id: 'prop_1', index: 1, kind: 'memory_write', risk: 'medium', summary: '记住部署端口', ageMinutes: 5 }],
    reminders: { total: 1, overdueCount: 0, escalated: false },
    config: { 'composer.dockEnabled': true, 'reminders.enabled': true, 'reminders.dockPollSeconds': 60 },
  };
  const states = [true, snapshot, true, false, false, null, null, 60];
  let hookIdx = 0;
  React.useState = (initial) => {
    const value = hookIdx < states.length ? states[hookIdx] : initial;
    hookIdx += 1;
    return [value, () => {}];
  };
  React.useEffect = () => {};
  try {
    const tree = Dock({ inputActions: { setDraft() {} } });
    const text = JSON.stringify(tree);
    assert.match(text, /待批 1 条/);
    assert.match(text, /批准/);
    assert.match(text, /记住部署端口/);
  } finally {
    React.useState = originalUseState;
    React.useEffect = originalUseEffect;
  }
});

test('client: the settings panel renders an offline notice before the first snapshot', () => {
  const { registrations } = mount();
  const Panel = find(registrations, 'settings.section').component;
  const tree = Panel({});
  assert.ok(tree, 'renders something while offline');
  const text = JSON.stringify(tree);
  assert.match(text, /Evolve/);
});

test('client: full panel renders audit log, expanded skill, expanded memory and conflicts without crashing', () => {
  const { registrations } = mount();
  const Panel = find(registrations, 'settings.section').component;
  const originalUseState = React.useState;
  const originalUseEffect = React.useEffect;

  const snapshot = {
    ok: true,
    plugin: { name: 'dsh-evolve-ultimate', version: '0.2.0' },
    dataDir: '/tmp/evolve',
    tokenizer: { kind: 'bigram', reason: 'test' },
    counts: { memories: 1, memories_active: 1, skills: 1, skills_active: 1, pending: 0, audit_rows: 2, projects: 1, applied: 1, openConflicts: 1 },
    ledger: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, savedChars: 300 },
    scheduler: { enabled: true, paused: false, intervalMinutes: 45, idleOnly: true, nightWindow: [2, 6], inHeavyWindow: false, lastRun: Date.now(), nextRun: Date.now() + 60_000, tasksByStatus: { done: 1 }, lastRuns: [] },
    sync: {
      enabled: true,
      backend: 'dir',
      conflictPolicy: 'version-first',
      dir: '/tmp/sync',
      state: { last_push_at: Date.now(), last_pull_at: Date.now() },
      conflicts: [{ id: 'cfl_1', kind: 'memory', entity_id: 'mem_1', status: 'open' }],
    },
    proposals: [],
    skills: [{ name: 'demo-skill', description: 'Demo skill', version: 2, versions: [1, 2], pinned: true, calls: 3, successes: 2, failures: 1, status: 'active', updatedAt: Date.now() }],
    nativeSkills: [],
    memories: [{ id: 'mem_1', kind: 'pitfall', title: '端口冲突', body: '8188 被占用', tags: 'port', status: 'active', confidence: 0.9, hits: 2, pinned: true, updatedAt: Date.now() }],
    audit: [
      { id: 'aud_1', at: Date.now(), actor: 'user', action: 'memory.pinned', targetKind: 'memory', targetId: 'mem_1', decision: 'applied', note: 'settings page' },
      { id: 'aud_2', at: null, actor: null, action: null, targetKind: null, targetId: null, decision: 'applied', note: null },
    ],
    config: { 'recall.enabled': true, 'approval.mode': 'tiered' },
  };

  // Recursive render helper that invokes function components and overrides specific useState hooks
  // to cover all 3 tabs (evolve, knowledge/memories, knowledge/skills, advanced/audit).
  function renderTab(activeTab, knowledgeSub = 'memories') {
    function renderNode(node) {
      if (!node || typeof node !== 'object') return node;
      if (Array.isArray(node)) return node.map(renderNode);
      if (typeof node.type === 'function') {
        const fnName = node.type.name;
        let hookIdx = 0;
        React.useState = (initial) => {
          const idx = hookIdx++;
          if (fnName === 'usePanel') {
            if (idx === 0) return [snapshot, () => {}];
          } else if (fnName === 'EvolveSettings') {
            if (idx === 0) return [snapshot, () => {}];
            if (idx === 6) return [activeTab, () => {}];
          } else if (fnName === 'KnowledgeTab') {
            if (idx === 0) return [knowledgeSub, () => {}];
          } else if (fnName === 'SkillsSection') {
            if (idx === 0) return ['demo-skill', () => {}];
            if (idx === 1) return [{ name: 'demo-skill', version: 2, viewedVersion: 1, content: '# Demo v1' }, () => {}];
            if (idx === 2) return ['1', () => {}];
          } else if (fnName === 'MemoriesSection') {
            if (idx === 4) return ['mem_1', () => {}];
          } else if (fnName === 'SyncAndAuditSection') {
            if (idx === 0) return [true, () => {}];
          }
          return [initial, () => {}];
        };
        return renderNode(node.type({ ...node.props, children: node.children }));
      }
      return { ...node, children: (node.children || []).map(renderNode) };
    }
    return JSON.stringify(renderNode({ type: Panel, props: {}, children: [] }));
  }

  React.useEffect = () => {};
  try {
    const evolveText = renderTab('evolve');
    assert.match(evolveText, /全自动进化/);

    const memoriesText = renderTab('knowledge', 'memories');
    assert.match(memoriesText, /8188 被占用/);

    const skillsText = renderTab('knowledge', 'skills');
    assert.match(skillsText, /# Demo v1/);
    assert.match(skillsText, /aria-expanded":false/);
    assert.match(skillsText, /展开（0）/);

    const advancedText = renderTab('advanced');
    assert.match(advancedText, /memory\.pinned/);
    assert.match(advancedText, /保留本地/);
  } finally {
    React.useState = originalUseState;
    React.useEffect = originalUseEffect;
  }
});
