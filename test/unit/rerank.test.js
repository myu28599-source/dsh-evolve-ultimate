import test from 'node:test';
import assert from 'node:assert/strict';
import { makeConfig } from '../helpers.js';
import {
  buildRankRequest,
  collectStream,
  draftSkillWithAux,
  parseRanking,
  readCandidates,
  reorder,
  summarizePitfallWithAux,
} from '../../src/rerank.js';
import { createRateLimiter, RateLimitError } from '../../src/ratelimit.js';

const candidates = [
  { id: 'mem_a', score: 0.9, relevance: 0.9, row: { id: 'mem_a', kind: 'fact', title: '部署端口', body: 'ComfyUI 监听 8188' } },
  { id: 'mem_b', score: 0.6, relevance: 0.6, row: { id: 'mem_b', kind: 'pitfall', title: '构建坑', body: '清缓存再装' } },
  { id: 'mem_c', score: 0.4, relevance: 0.4, row: { id: 'mem_c', kind: 'env', title: '环境变量', body: 'AGNES_API_KEY' } },
];

function streamOf(lines) {
  return async function* stream() {
    yield { type: 'text-delta', index: 0, text: lines.join('\n') };
    yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 30 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
}

test('aux: the request clips bodies and respects the input budget', () => {
  const request = buildRankRequest(candidates, '端口是多少', { maxInputChars: 200, bodyChars: 40 });
  assert.equal(request.included, candidates.length);
  assert.ok(request.messages[0].content[0].text.length <= 400);
  const tiny = buildRankRequest(candidates, '端口', { maxInputChars: 80, bodyChars: 20 });
  assert.ok(tiny.included < candidates.length);
  assert.match(request.system, /<id>/);
});

test('aux: parsing keeps known ids, clamps scores and drops junk', () => {
  const allowed = new Set(candidates.map((candidate) => candidate.id));
  const order = parseRanking(
    ['mem_b\t0.95\tmost relevant', 'mem_a | 7 | clamp', 'mem_zzz\t1\tinvented', 'noise line', '', 'mem_b\t0.1\tduplicate'].join('\n'),
    allowed,
  );
  assert.deepEqual(order.map((entry) => entry.id), ['mem_b', 'mem_a']);
  assert.equal(order[0].relevance, 0.95);
  assert.equal(order[1].relevance, 1);
});

test('aux: a usable ranking replaces the RRF order', async () => {
  const cfg = makeConfig();
  const result = await readCandidates({
    candidates,
    query: '端口',
    cfg,
    stream: streamOf(['mem_c\t0.99\tbest', 'mem_b\t0.5\tok']),
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'aux');
  assert.equal(result.order[0].id, 'mem_c');
  assert.equal(result.order.at(-1).id, 'mem_a', 'omitted candidates keep RRF order at the tail');
  assert.equal(result.usage.inputTokens, 120);
  const reranked = reorder(candidates, result.order);
  assert.deepEqual(reranked.map((entry) => entry.id), ['mem_c', 'mem_b', 'mem_a']);
  assert.ok(reranked[0].score > reranked[1].score);
});

test('aux: host mode omits provider/model so the host picks its main model', async () => {
  const seen = [];
  const stream = async function* (options) {
    seen.push(options);
    yield { type: 'text-delta', index: 0, text: 'mem_c\t0.99\tbest' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const cfg = makeConfig({ auxModel: { mode: 'host' } });
  assert.equal(cfg.auxModel.provider, '');
  assert.equal(cfg.auxModel.model, '');
  const result = await readCandidates({ candidates, query: '端口', cfg, stream });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'aux');
  assert.equal(seen.length, 1);
  assert.equal('provider' in seen[0], false, 'host mode sends no provider');
  assert.equal('model' in seen[0], false, 'host mode sends no model');

  // The default agnes preset still sends both, as do skill/pitfall calls.
  const agnesCfg = makeConfig();
  const agnesSeen = [];
  const agnesStream = async function* (options) {
    agnesSeen.push(options);
    yield { type: 'text-delta', index: 0, text: 'mem_c\t0.99\tbest' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  await readCandidates({ candidates, query: '端口', cfg: agnesCfg, stream: agnesStream });
  assert.equal(agnesSeen[0].provider, 'agnes');
  assert.equal(agnesSeen[0].model, 'agnes-3.0-flash');

  const draftSeen = [];
  const draftStream = async function* (options) {
    draftSeen.push(options);
    yield { type: 'text-delta', index: 0, text: '{"description":"Does the repeated thing","whenToUse":"when it repeats","steps":["one","two"]}' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const drafted = await draftSkillWithAux({ sample: 'do it again', count: 3, cfg, stream: draftStream });
  assert.equal(drafted.ok, true);
  assert.equal('provider' in draftSeen[0], false, 'host mode omits provider from skill drafts too');
  assert.equal('model' in draftSeen[0], false, 'host mode omits model from skill drafts too');
});

test('aux: an unparsable answer degrades to RRF after retrying', async () => {
  const cfg = makeConfig({ auxModel: { retry: { max: 1, baseMs: 1, jitter: 0 } } });
  let calls = 0;
  const stream = async function* () {
    calls += 1;
    yield { type: 'text-delta', index: 0, text: 'I think the second one is better.' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const result = await readCandidates({ candidates, query: '端口', cfg, stream, sleepFn: async () => {}, random: () => 0.5 });
  assert.equal(result.ok, false);
  assert.equal(result.degraded, 'failed');
  assert.equal(result.mode, 'rrf');
  assert.equal(result.attempts, 2);
  assert.equal(calls, 2);
  assert.equal(result.order[0].id, 'mem_a');
});

test('aux: local rate limiting degrades without a second call', async () => {
  const cfg = makeConfig();
  const now = () => 1000;
  const limiter = createRateLimiter({ rpm: 1, burst: 1 }, now);
  assert.equal(limiter.take().ok, true);
  let calls = 0;
  const stream = async function* () {
    calls += 1;
    yield { type: 'text-delta', index: 0, text: 'mem_a\t1\tfine' };
  };
  const result = await readCandidates({ candidates, query: 'x', cfg, stream, limiter });
  assert.equal(result.ok, false);
  assert.equal(result.degraded, 'rate_limited');
  assert.equal(result.attempts, 1);
  assert.equal(calls, 0);
});

test('aux: onRateLimited=defer reports a deferral the scheduler can queue', async () => {
  const cfg = makeConfig({ auxModel: { onRateLimited: 'defer' } });
  const now = () => 1000;
  const limiter = createRateLimiter({ rpm: 1, burst: 1 }, now);
  limiter.take();
  const result = await readCandidates({ candidates, query: 'x', cfg, stream: streamOf([]), limiter });
  assert.equal(result.ok, false);
  assert.equal(result.degraded, 'deferred');
  assert.ok(result.retryAfterMs >= 0);
});

test('aux: a timeout degrades instead of hanging the turn', async () => {
  const cfg = makeConfig({ auxModel: { timeoutMs: 15 } });
  const stream = async function* () {
    await new Promise(() => {});
    yield { type: 'text-delta', index: 0, text: 'never' };
  };
  const result = await readCandidates({ candidates, query: 'x', cfg, stream });
  assert.equal(result.ok, false);
  assert.equal(result.degraded, 'timeout');
});

test('aux: provider rate-limit errors are surfaced as rate_limited', async () => {
  const cfg = makeConfig();
  const stream = function* () {
    throw new RateLimitError('429 from provider', { retryAfterMs: 5000 });
  };
  const result = await readCandidates({ candidates, query: 'x', cfg, stream, sleepFn: async () => {} });
  assert.equal(result.ok, false);
  assert.equal(result.degraded, 'rate_limited');
});

test('aux: disabled aux returns the deterministic order without calling the model', async () => {
  const cfg = makeConfig({ auxModel: { enabled: false } });
  let called = false;
  const stream = async function* () {
    called = true;
    yield { type: 'text-delta', index: 0, text: '' };
  };
  const result = await readCandidates({ candidates, query: 'x', cfg, stream });
  assert.equal(result.mode, 'rrf');
  assert.equal(called, false);
});

test('aux: the 10 RPM policy holds a burst then spaces calls by 6 seconds', () => {
  let now = 0;
  const limiter = createRateLimiter({ rpm: 10, burst: 3 }, () => now);
  assert.equal(limiter.take().ok, true);
  assert.equal(limiter.take().ok, true);
  assert.equal(limiter.take().ok, true);
  const fourth = limiter.take();
  assert.equal(fourth.ok, false);
  assert.equal(fourth.waitMs, 6000, '10 RPM = one call per 6s once the burst is gone');
  now += 6000;
  assert.equal(limiter.take().ok, true);
});

test('aux: collectStream raises on an error finish chunk', async () => {
  const stream = async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'server_error' } } };
  };
  await assert.rejects(() => collectStream(stream, {}), /boom/);
});

test('aux: draftSkillWithAux and summarizePitfallWithAux parse JSON and degrade cleanly', async () => {
  const cfg = makeConfig({ auxModel: 'agnes/agnes-3.0-flash', auxEnabled: true });
  const skillStream = async function* () {
    yield {
      type: 'text-delta',
      text: '```json\n{"description":"Deploy HAP package","whenToUse":"When building HarmonyOS HAP","steps":["Check JAVA_HOME","Run hvigorw assembleHap","Verify output"]}\n```',
    };
    yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 30 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const draftRes = await draftSkillWithAux({ sample: 'build hap', count: 3, cfg, stream: skillStream });
  assert.equal(draftRes.ok, true);
  assert.equal(draftRes.mode, 'aux');
  assert.equal(draftRes.draft.steps.length, 3);

  const pitfallStream = async function* () {
    yield { type: 'text-delta', text: '{"title":"Missing jbr/bin in PATH","body":"Ensure JAVA_HOME includes jbr/bin before running hvigorw."}' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const pitfallRes = await summarizePitfallWithAux({ sample: 'ENOENT java', count: 3, cfg, stream: pitfallStream });
  assert.equal(pitfallRes.ok, true);
  assert.equal(pitfallRes.pitfall.title, 'Missing jbr/bin in PATH');

  const broken = async function* () {
    yield { type: 'text-delta', text: 'not json at all' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const fallback = await draftSkillWithAux({ sample: 'build hap', cfg, stream: broken, sleepFn: async () => {} });
  assert.equal(fallback.ok, false);
  assert.equal(fallback.mode, 'deterministic');
});
