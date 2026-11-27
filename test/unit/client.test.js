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

test('client: the settings panel renders an offline notice before the first snapshot', () => {
  const { registrations } = mount();
  const Panel = find(registrations, 'settings.section').component;
  const tree = Panel({});
  assert.ok(tree, 'renders something while offline');
  const text = JSON.stringify(tree);
  assert.match(text, /Evolve/);
});
