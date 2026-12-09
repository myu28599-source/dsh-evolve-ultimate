import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpenAIStream, resolveAuxApiKey, testAuxConnection } from '../../src/aux-openai.js';
import { normalizeConfig } from '../../src/config.js';
import { collectStream } from '../../src/rerank.js';
import { panelState, runPanelActionAsync, sanitizeConfigPatch } from '../../src/panel.js';
import { createEngine } from '../../index.js';

const KEY = 'sk-test-1234567890abcd';

function auxCfg(overrides = {}) {
  return normalizeConfig({
    auxModel: {
      transport: 'openai',
      apiBase: 'https://api.example.com/v1/',
      apiKey: KEY,
      model: 'my-model',
      ...overrides,
    },
  });
}

function jsonResponse(payload, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: async () => payload,
  };
}

test('aux-openai: resolveAuxApiKey prefers the panel key, then the named env var, then the default env var', () => {
  const env = { EVOLVE_AUX_API_KEY: 'env-default', MY_KEY: 'env-named' };
  assert.equal(resolveAuxApiKey(auxCfg(), env), KEY);
  assert.equal(resolveAuxApiKey(auxCfg({ apiKey: '', apiKeyEnv: 'MY_KEY' }), env), 'env-named');
  assert.equal(resolveAuxApiKey(auxCfg({ apiKey: '' }), env), 'env-default');
  assert.equal(resolveAuxApiKey(auxCfg({ apiKey: '' }), {}), '');
});

test('aux-openai: normalizeConfig cleans transport and api fields', () => {
  // A bogus transport with the default agnes provider migrates to the agnes
  // preset (direct transport), it is not kept as a host setup.
  const cfg = auxCfg({ transport: 'bogus', apiBase: ' https://x.example/v1/// ', apiKey: '  k  ', apiKeyEnv: '  E  ' });
  assert.equal(cfg.auxModel.mode, 'agnes');
  assert.equal(cfg.auxModel.transport, 'openai', 'the agnes preset always uses the direct transport');
  assert.equal(cfg.auxModel.apiBase, 'https://x.example/v1', 'trailing slashes are stripped');
  assert.equal(cfg.auxModel.apiKey, 'k');
  assert.equal(cfg.auxModel.apiKeyEnv, 'E');
  assert.equal(auxCfg().auxModel.transport, 'openai');
  assert.equal(auxCfg().auxModel.mode, 'custom', 'an explicit openai transport means custom mode');
  assert.equal(normalizeConfig({}).auxModel.transport, 'openai');
  assert.equal(normalizeConfig({}).auxModel.mode, 'agnes');
});

test('aux-openai: the stream posts an OpenAI-shaped request and collectStream reads text + usage', async () => {
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url, init });
    return jsonResponse({
      choices: [{ message: { content: 'ranked output' } }],
      usage: { prompt_tokens: 11, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 3 } },
    });
  };
  const stream = createOpenAIStream({ cfg: auxCfg(), env: {}, fetchFn });
  const { text, usage } = await collectStream(stream, {
    system: 'be brief',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello ' }, { type: 'text', text: 'world' }] }],
    temperature: 0.5,
    maxTokens: 42,
  });
  assert.equal(text, 'ranked output');
  assert.deepEqual(usage, { inputTokens: 11, outputTokens: 7, cacheReadTokens: 3 });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://api.example.com/v1/chat/completions', 'trailing slash on apiBase is handled');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers.authorization, `Bearer ${KEY}`);
  const body = JSON.parse(seen[0].init.body);
  assert.equal(body.model, 'my-model');
  assert.equal(body.stream, false);
  assert.equal(body.temperature, 0.5);
  assert.equal(body.max_tokens, 42);
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'hello world' },
  ]);
  assert.ok(!seen[0].init.body.includes('authorization'), 'no header leak into the body');
  assert.ok(!JSON.stringify(body).includes(KEY), 'the key never appears in the request body');
});

test('aux-openai: an apiBase already ending in /chat/completions is used as-is', async () => {
  const urls = [];
  const fetchFn = async (url) => {
    urls.push(url);
    return jsonResponse({ choices: [{ message: { content: 'x' } }] });
  };
  const stream = createOpenAIStream({ cfg: auxCfg({ apiBase: 'https://api.example.com/v1/chat/completions' }), env: {}, fetchFn });
  await collectStream(stream, { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
  assert.deepEqual(urls, ['https://api.example.com/v1/chat/completions']);
});

test('aux-openai: HTTP 429 surfaces status + retryAfterMs and never leaks the key', async () => {
  const fetchFn = async () => jsonResponse({}, { status: 429, headers: { 'retry-after': '2' } });
  const stream = createOpenAIStream({ cfg: auxCfg(), env: {}, fetchFn });
  await assert.rejects(
    collectStream(stream, { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
    (error) => {
      assert.equal(error.code, 'aux_http');
      assert.equal(error.status, 429);
      assert.equal(error.retryAfterMs, 2000);
      assert.ok(!String(error.message).includes(KEY));
      return true;
    },
  );
});

test('aux-openai: testAuxConnection reports ok/latency and structured failures', async () => {
  const okFetch = async () => jsonResponse({ choices: [{ message: { content: 'pong' } }] });
  const ok = await testAuxConnection({ cfg: auxCfg(), env: {}, fetchFn: okFetch });
  assert.equal(ok.ok, true);
  assert.equal(ok.model, 'my-model');
  assert.equal(typeof ok.latencyMs, 'number');

  const failFetch = async () => jsonResponse({}, { status: 401 });
  const failed = await testAuxConnection({ cfg: auxCfg(), env: {}, fetchFn: failFetch });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /401/);
  assert.ok(!failed.error.includes(KEY));

  const host = await testAuxConnection({ cfg: normalizeConfig({ auxModel: { mode: 'host' } }), env: {}, fetchFn: okFetch });
  assert.equal(host.ok, false, 'host mode has nothing to test');
  assert.match(host.error, /没有可测试的自定义 API/);
});

test('aux-openai: testAuxConnection in agnes mode hits the preset address and model', async () => {
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url, init });
    return jsonResponse({ choices: [{ message: { content: 'pong' } }] });
  };
  const cfg = normalizeConfig({ auxModel: { mode: 'agnes', apiKey: KEY } });
  const ok = await testAuxConnection({ cfg, env: {}, fetchFn });
  assert.equal(ok.ok, true);
  assert.equal(ok.model, 'agnes-3.0-flash');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://apihub.agnes-ai.com/v1/chat/completions', 'agnes mode fills the preset address');
  assert.equal(JSON.parse(seen[0].init.body).model, 'agnes-3.0-flash');

  const noKey = await testAuxConnection({ cfg: normalizeConfig({ auxModel: { mode: 'agnes' } }), env: {}, fetchFn });
  assert.equal(noKey.ok, false);
  assert.match(noKey.error, /未配置 API Key/);
  assert.equal(seen.length, 1, 'no request is made without a key');
});

test('aux-openai: testAuxConnection in custom mode still requires address and model', async () => {
  const okFetch = async () => jsonResponse({ choices: [{ message: { content: 'pong' } }] });
  const noBase = await testAuxConnection({
    cfg: normalizeConfig({ auxModel: { mode: 'custom', model: 'my-model', apiKey: KEY } }),
    env: {},
    fetchFn: okFetch,
  });
  assert.equal(noBase.ok, false);
  assert.match(noBase.error, /未填写 API 地址/);
  const noModel = await testAuxConnection({
    cfg: normalizeConfig({ auxModel: { mode: 'custom', apiBase: 'https://api.example.com/v1', apiKey: KEY } }),
    env: {},
    fetchFn: okFetch,
  });
  assert.equal(noModel.ok, false);
  assert.match(noModel.error, /未填写模型名/);
});

test('aux-openai: panel masks the stored key, ignores a returned mask, and aux-test uses the live config', async () => {
  // A masked value coming back from the page must not overwrite the real key.
  assert.equal(sanitizeConfigPatch({ 'auxModel.apiKey': '••••abcd' }), null);
  assert.deepEqual(sanitizeConfigPatch({ 'auxModel.apiKey': 'sk-new-9999' }), { auxModel: { apiKey: 'sk-new-9999' } });
  assert.deepEqual(sanitizeConfigPatch({ 'auxModel.transport': 'openai', 'auxModel.apiBase': 'https://a.example/v1' }), {
    auxModel: { transport: 'openai', apiBase: 'https://a.example/v1' },
  });
  assert.equal(sanitizeConfigPatch({ 'auxModel.transport': 'bogus' }), null);

  const engine = createEngine(
    { auxModel: { transport: 'openai', apiBase: 'https://api.example.com/v1', apiKey: KEY, model: 'my-model' } },
    { dbFile: ':memory:', env: {}, home: 'C:\\home', resolveCwd: () => 'C:\\work\\alpha' },
  );
  const state = panelState({ db: engine.db, cfg: engine.cfg, engine });
  assert.equal(state.config['auxModel.apiKey'], '••••abcd', 'only the mask + last 4 leave the host');
  assert.ok(!JSON.stringify(state.config).includes(KEY), 'the full key is never in the snapshot');
  assert.equal(state.config['auxModel.transport'], 'openai');

  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => jsonResponse({ choices: [{ message: { content: 'pong' } }] });
    const tested = await runPanelActionAsync({
      db: engine.db,
      cfg: engine.cfg,
      engine,
      tokenizer: engine.tokenizer,
      body: { action: 'aux-test' },
    });
    assert.equal(tested.ok, true);
    assert.equal(tested.auxTest.ok, true);
    assert.equal(tested.auxTest.model, 'my-model');

    globalThis.fetch = async () => jsonResponse({}, { status: 500 });
    const failed = await runPanelActionAsync({
      db: engine.db,
      cfg: engine.cfg,
      engine,
      tokenizer: engine.tokenizer,
      body: { action: 'aux-test' },
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.auxTest.ok, false);
    assert.ok(!String(failed.error).includes(KEY));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('aux-openai: the engine picks the direct stream when transport=openai and a key resolves', async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse({
      choices: [
        {
          message: {
            content:
              '{"name":"demo-skill","description":"Does the repeated thing","whenToUse":"when the request repeats","steps":["step one","step two"]}',
          },
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    });
  };
  const engine = createEngine(
    { auxModel: { transport: 'openai', apiBase: 'https://api.example.com/v1', apiKey: KEY, model: 'my-model' } },
    { dbFile: ':memory:', env: {}, home: 'C:\\home', resolveCwd: () => 'C:\\work\\alpha', fetchFn },
  );
  assert.equal(engine.aux.available, true, 'openai mode does not depend on a host stream');
  const drafted = await engine.aux.draftSkill({ sample: 'do the thing again', count: 3 });
  assert.equal(calls.length >= 1, true);
  assert.equal(calls[0].url, 'https://api.example.com/v1/chat/completions');
  assert.equal(drafted.ok, true);

  const hostEngine = createEngine({}, { dbFile: ':memory:', env: {}, home: 'C:\\home', resolveCwd: () => 'C:\\work\\alpha' });
  assert.equal(hostEngine.aux.available, false, 'host mode without a host stream stays unavailable');
});
