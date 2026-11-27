/** Shared test fixtures: in-memory database, bigram tokenizer, fake Harness context. */
import { normalizeConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createTokenizer } from '../src/text.js';
import { createEngine } from '../index.js';

export const ROOT = 'C:\\work\\alpha';
export const OTHER_ROOT = 'C:\\work\\beta';

export function makeDb() {
  return openDatabase(':memory:');
}

export function makeTokenizer(mode = 'bigram') {
  return createTokenizer({ mode });
}

export function makeConfig(overrides = {}) {
  return normalizeConfig(overrides);
}

export function makeEngine({ config = {}, root = ROOT, now = 1_700_000_000_000 } = {}) {
  let clockValue = now;
  const engine = createEngine(config, {
    dbFile: ':memory:',
    resolveCwd: () => root,
    clock: () => clockValue,
    loadJieba: async () => {
      throw new Error('jieba disabled in tests');
    },
    env: {},
    home: 'C:\\home',
  });
  return {
    engine,
    tick(ms = 1000) {
      clockValue += ms;
      return clockValue;
    },
    setClock(value) {
      clockValue = value;
    },
  };
}

/** Minimal Cordis-like context: only the surface `apply()` actually touches. */
export function fakeContext({ root = ROOT, llm = null, approval = null } = {}) {
  const tools = new Map();
  const sections = new Map();
  const providers = [];
  const commands = new Map();
  const handlers = new Map();
  const disposers = [];

  const services = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => tools.delete(definition.name);
      },
    },
    systemPrompt: {
      section(section) {
        sections.set(section.name, section);
        return () => sections.delete(section.name);
      },
    },
    skills: {
      registerProvider(create) {
        providers.push(create({ signal: new AbortController().signal, invalidate() {} }));
        return () => providers.pop();
      },
    },
    commands: {
      register(definition) {
        commands.set(definition.name, definition);
        return () => commands.delete(definition.name);
      },
    },
    sessions: {
      get(id) {
        return id ? { id, header: { cwd: root } } : undefined;
      },
    },
    workingDirectory: {
      get() {
        return root;
      },
    },
  };
  if (llm) services.llm = llm;
  if (approval) {
    services.approval = {
      async request(request) {
        return approval(request);
      },
    };
  }

  const context = {
    // Real bundle contexts expose injected services as properties (`ctx.tools`),
    // while `ctx.get(name)` only resolves realm-global ones. Tests get both so
    // the property-first resolution path is exercised.
    ...services,
    get(name) {
      return services[name];
    },
    effect(fn) {
      const dispose = fn();
      disposers.push(dispose);
      return dispose;
    },
    on(name, handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {
        const current = handlers.get(name) ?? [];
        handlers.set(
          name,
          current.filter((item) => item !== handler),
        );
      };
    },
    emit(name, ...args) {
      return Promise.all((handlers.get(name) ?? []).map((handler) => handler(...args)));
    },
  };

  return { ctx: context, tools, sections, providers, commands, handlers, disposers, services };
}
