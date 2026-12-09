import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, normalizeConfig, mergeConfig, resolveDataDir } from '../../src/config.js';
import { normalizeText, bigramTokens, fingerprint, ftsQuery, createTokenizer } from '../../src/text.js';
import { openDatabase, migrate, SCHEMA_VERSION } from '../../src/db.js';

test('config: defaults are stable and independent between normalisations', () => {
  const a = normalizeConfig({});
  const b = normalizeConfig({});
  a.inject.tiers.push({ at: 2, keep: 0 });
  assert.equal(b.inject.tiers.length, 3);
  assert.equal(a.inject.budgetChars, 1200);
  assert.equal(a.inject.hardCapChars, 2400);
  assert.equal(a.approval.lowRiskAuto, false);
  assert.equal(a.approval.highRisk, 'always-ask');
});

test('config: the composer dock is on by default and can be turned off explicitly', () => {
  assert.equal(DEFAULT_CONFIG.composer.dockEnabled, true);
  assert.equal(DEFAULT_CONFIG.nativeSkills.enabled, true);
  assert.equal(DEFAULT_CONFIG.skills.maxContentChars, 60000);
  assert.equal(normalizeConfig({}).composer.dockEnabled, true);
  assert.equal(normalizeConfig({ composer: { dockEnabled: false } }).composer.dockEnabled, false);
});

test('config: deep merge keeps nested defaults', () => {
  const merged = mergeConfig(DEFAULT_CONFIG, { recall: { bm25Pool: 9 } });
  assert.equal(merged.recall.bm25Pool, 9);
  assert.equal(merged.recall.tokenizer, 'jieba');
});

test('config: hard cap is never below the budget', () => {
  const cfg = normalizeConfig({ inject: { budgetChars: 3000, hardCapChars: 500 } });
  assert.equal(cfg.inject.hardCapChars, 3000);
});

test('config: auxModel defaults to the agnes preset at 10 RPM with a deterministic fallback', () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.auxModel.mode, 'agnes');
  assert.equal(cfg.auxModel.provider, 'agnes');
  assert.equal(cfg.auxModel.model, 'agnes-3.0-flash');
  assert.equal(cfg.auxModel.transport, 'openai');
  assert.equal(cfg.auxModel.apiBase, 'https://apihub.agnes-ai.com/v1');
  assert.equal(cfg.auxModel.rpm, 10);
  assert.equal(cfg.auxModel.burst, 3);
  assert.equal(cfg.auxModel.fallback, 'deterministic');
  assert.equal(cfg.auxModel.fallbackModel, undefined, 'no second free model is used as a fallback');
});

test('config: `auxModel: provider/model` shorthand and flat aux keys are accepted', () => {
  const cfg = normalizeConfig({
    auxModel: 'agnes/agnes-3.0-flash',
    auxFallback: 'deterministic',
    auxRateLimitRpm: 10,
  });
  assert.equal(cfg.auxModel.mode, 'agnes', 'the agnes shorthand migrates to the agnes preset');
  assert.equal(cfg.auxModel.provider, 'agnes');
  assert.equal(cfg.auxModel.model, 'agnes-3.0-flash');
  assert.equal(cfg.auxModel.rpm, 10);
  assert.equal(cfg.auxModel.fallback, 'deterministic');
  // A bare model name has no provider to infer from, so it lands on the
  // agnes preset and the preset model wins.
  assert.equal(normalizeConfig({ auxModel: 'some-model' }).auxModel.mode, 'agnes');
  assert.equal(normalizeConfig({ auxModel: 'some-model' }).auxModel.model, 'agnes-3.0-flash');
  assert.equal(normalizeConfig({ auxRateLimitRpm: 0 }).auxModel.rpm, 10, 'invalid rates fall back to 10');
});

test('config: auxModel mode is inferred from transport/provider, explicit mode wins', () => {
  // host + agnes -> agnes preset (address filled, key kept when given)
  const legacy = normalizeConfig({ auxModel: { transport: 'host', provider: 'agnes', model: 'agnes-3.0-flash' } });
  assert.equal(legacy.auxModel.mode, 'agnes');
  assert.equal(legacy.auxModel.transport, 'openai');
  assert.equal(legacy.auxModel.apiBase, 'https://apihub.agnes-ai.com/v1');
  const legacyKey = normalizeConfig({
    auxModel: { transport: 'host', provider: 'agnes', apiBase: 'https://api.agnes-ai.cn/v1', apiKey: 'sk-kept' },
  });
  assert.equal(legacyKey.auxModel.mode, 'agnes');
  assert.equal(legacyKey.auxModel.apiBase, 'https://api.agnes-ai.cn/v1', 'an explicit apiBase is kept');
  assert.equal(legacyKey.auxModel.apiKey, 'sk-kept', 'an explicit apiKey is kept');

  // openai transport -> custom (nothing pre-filled)
  const custom = normalizeConfig({
    auxModel: { transport: 'openai', apiBase: 'https://api.example.com/v1', apiKey: 'sk-x', model: 'my-model', provider: 'mine' },
  });
  assert.equal(custom.auxModel.mode, 'custom');
  assert.equal(custom.auxModel.transport, 'openai');
  assert.equal(custom.auxModel.apiBase, 'https://api.example.com/v1');
  assert.equal(custom.auxModel.model, 'my-model');
  const customBlank = normalizeConfig({ auxModel: { transport: 'openai' } });
  assert.equal(customBlank.auxModel.mode, 'custom');
  assert.equal(customBlank.auxModel.apiBase, '', 'custom mode never pre-fills an address');
  assert.equal(customBlank.auxModel.model, '', 'custom mode never pre-fills a model');

  // host + a non-agnes provider -> host (provider/model are dropped: the
  // host resolves its own current main model)
  const host = normalizeConfig({ auxModel: { transport: 'host', provider: 'deepseek', model: 'deepseek-chat' } });
  assert.equal(host.auxModel.mode, 'host');
  assert.equal(host.auxModel.transport, 'host');
  assert.equal(host.auxModel.provider, '');
  assert.equal(host.auxModel.model, '');

  // An explicit mode beats the inference from transport/provider.
  assert.equal(normalizeConfig({ auxModel: { mode: 'host', transport: 'openai', provider: 'agnes' } }).auxModel.mode, 'host');
  assert.equal(normalizeConfig({ auxModel: { mode: 'custom', transport: 'host', provider: 'agnes' } }).auxModel.mode, 'custom');
  assert.equal(normalizeConfig({ auxModel: { mode: 'bogus', transport: 'host', provider: 'agnes' } }).auxModel.mode, 'agnes', 'an invalid mode falls back to inference');
});

test('config: auxModel auto-enables only when a model is configured', () => {
  assert.equal(normalizeConfig({}).auxModel.enabled, true);
  // Host mode has no model of its own, so 'auto' still means on.
  assert.equal(normalizeConfig({ auxModel: { mode: 'host' } }).auxModel.enabled, true);
  assert.equal(normalizeConfig({ auxModel: { mode: 'custom', model: '' } }).auxModel.enabled, false);
});

test('config: scheduler accepts snake_case and camelCase spellings', () => {
  const snake = normalizeConfig({ scheduler: { interval_minutes: 30, max_concurrency: 2 } });
  assert.equal(snake.scheduler.interval_minutes, 30);
  assert.equal(snake.scheduler.max_concurrency, 2);
  const camel = normalizeConfig({ scheduler: { intervalMinutes: 25, idleOnly: true } });
  assert.equal(camel.scheduler.interval_minutes, 25);
  assert.equal(camel.scheduler.idle_only, true);
});

test('config: scheduler interval and concurrency are clamped', () => {
  const cfg = normalizeConfig({ scheduler: { interval_minutes: 1, max_concurrency: 99, misfire_grace_minutes: -5 } });
  assert.equal(cfg.scheduler.interval_minutes, 5);
  assert.equal(cfg.scheduler.max_concurrency, 4);
  assert.equal(cfg.scheduler.misfire_grace_minutes, 0);
});

test('config: dataDir resolves env placeholders and falls back to the profile', () => {
  assert.equal(resolveDataDir('', { DSH_PROFILE_DIR: 'C:\\p' }, 'C:\\h'), 'C:\\p/.dsh-evolve-ultimate');
  assert.equal(resolveDataDir('${DSH_PROFILE_DIR}/x', { DSH_PROFILE_DIR: 'C:\\p' }, 'C:\\h'), 'C:\\p/x');
  assert.equal(resolveDataDir('~/e', {}, 'C:\\h'), 'C:\\h/e');
});

test('text: normalisation folds width, case and punctuation', () => {
  const input = String.fromCharCode(0xff28, 0xff45, 0xff4c, 0xff4c, 0xff4f, 0xff0c) + ' Workd!';
  assert.equal(normalizeText(input), 'hello workd');
  assert.equal(normalizeText('  a\n\tb  '), 'a b');
});

test('text: bigram tokens cover CJK pairs and ascii words', () => {
  const tokens = bigramTokens('跨会话记忆 evolve_ultimate');
  assert.ok(tokens.includes('跨会'));
  assert.ok(tokens.includes('记忆'));
  assert.ok(tokens.includes('evolve_ultimate'));
});

test('text: fingerprint is stable and normalisation-insensitive', () => {
  assert.equal(fingerprint('Hello, World'), fingerprint('hello world'));
  assert.notEqual(fingerprint('a'), fingerprint('b'));
});

test('text: ftsQuery quotes terms and returns null when empty', () => {
  assert.equal(ftsQuery([]), null);
  assert.equal(ftsQuery(['记忆', '检索']), '"记忆" OR "检索"');
  assert.ok(ftsQuery(['he"llo']).includes('""'));
});

test('text: tokenizer degrades to bigram when jieba is unavailable', async () => {
  const tokenizer = createTokenizer({
    mode: 'jieba',
    loadJieba: async () => {
      throw new Error('not installed');
    },
  });
  await tokenizer.init();
  assert.equal(tokenizer.kind, 'bigram');
  assert.match(tokenizer.reason, /jieba-unavailable/);
  const tokens = tokenizer.tokenize('跨会话记忆');
  assert.ok(tokens.length > 1);
  assert.ok(tokenizer.indexText('跨会话记忆').includes(' '));
});

test('text: tokenizer uses an injected jieba stand-in when provided', async () => {
  const tokenizer = createTokenizer({
    mode: 'jieba',
    loadJieba: async () => ({
      Jieba: {
        withDict: () => ({ cutForSearch: (text) => text.split('') }),
      },
      dict: new Uint8Array([1]),
    }),
  });
  await tokenizer.init();
  assert.equal(tokenizer.kind, 'jieba');
  assert.deepEqual(tokenizer.tokenize('记忆'), ['记', '忆', '记忆']);
});

test('db: migration is idempotent and versioned', () => {
  const db = openDatabase(':memory:');
  const first = db.get('SELECT v FROM schema_meta WHERE k = ?', 'schema_version');
  assert.equal(first.v, String(SCHEMA_VERSION));
  const tables = db.all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((row) => row.name);
  for (const required of [
    'memory',
    'memory_fts',
    'memory_bigram',
    'skill',
    'skill_version',
    'proposal',
    'audit',
    'token_ledger',
    'scheduler_task',
    'scheduler_run',
    'reflect_log',
  ]) {
    assert.ok(tables.includes(required), `missing table ${required}`);
  }
  db.close();
});

test('db: transaction rolls back on throw', () => {
  const db = openDatabase(':memory:');
  assert.throws(() =>
    db.tx(() => {
      db.run('INSERT INTO kv(k, v, updated_at) VALUES (?,?,?)', 'k1', 'v1', 1);
      throw new Error('boom');
    }),
  );
  assert.equal(db.get('SELECT * FROM kv WHERE k = ?', 'k1'), undefined);
  db.close();
});

test('db: nested transactions reuse the outer one', () => {
  const db = openDatabase(':memory:');
  db.tx(() => {
    db.run('INSERT INTO kv(k, v, updated_at) VALUES (?,?,?)', 'outer', '1', 1);
    db.tx(() => db.run('INSERT INTO kv(k, v, updated_at) VALUES (?,?,?)', 'inner', '1', 1));
  });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM kv').n, 2);
  db.close();
});

test('db: a newer schema version refuses to open', () => {
  const db = openDatabase(':memory:');
  db.run('UPDATE schema_meta SET v = ? WHERE k = ?', '99', 'schema_version');
  assert.throws(() => migrate(db.raw), /newer than this plugin/);
  db.close();
});
