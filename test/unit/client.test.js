import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * The client half is a browser script that registers itself through
 * `window.__ModuleLoader__`. The module body runs once, so we capture that
 * registration at import time and exercise its contract with a React shim:
 * exactly one dock entry, and writes only through `inputActions.setDraft`.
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
  assert.equal(registrations.length, 1);
  return { ctx, registration: registrations[0] };
}

test('client: the module registers exactly one composer-dock entry', () => {
  assert.equal(captured.length, 1);
  assert.equal(captured[0].id, 'dsh-evolve-ultimate');
  const { ctx, registration } = mount();
  assert.equal(ctx.injected, 'conversation.composer.dock');
  assert.equal(registration.options.name, 'conversation.composer.dock');
  assert.equal(registration.options.id, 'evolve-approval');
  assert.equal(typeof registration.component, 'function');
});

test('client: without inputActions the entry renders nothing', () => {
  const { registration } = mount();
  const Component = registration.component;
  assert.equal(Component({}), null);
  assert.equal(Component({ inputActions: {} }), null);
});

test('client: chips write /evolve lines through the official draft API', () => {
  const { registration } = mount();
  const Component = registration.component;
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
  const { registration } = mount();
  const Component = registration.component;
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
