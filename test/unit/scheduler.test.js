import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeDb, makeTokenizer, makeConfig, ROOT } from '../helpers.js';
import { openDatabase } from '../../src/db.js';
import { ensureProject, remember, listMemories } from '../../src/memory.js';
import { saveSkill } from '../../src/skills.js';
import { bumpSignal, hotSignals } from '../../src/signals.js';
import { createRateLimiter, runWithPolicy, RateLimitError } from '../../src/ratelimit.js';
import {
  claimTasks,
  enqueue,
  isHeavyWindow,
  isPaused,
  nextHeavyWindowStart,
  runSchedulerCycle,
  schedulerStatus,
  setPaused,
} from '../../src/scheduler.js';
import { createHandlers, noteTurn, proposeMerges, proposeSkillReviews, reflectSession, reflectSessionWithAux } from '../../src/reflect.js';
import { createTrajectoryTracker } from '../../src/trajectory.js';

const setup = (overrides = {}) => {
  const db = makeDb();
  const tokenizer = makeTokenizer();
  const cfg = makeConfig(overrides);
  const project = ensureProject(db, ROOT, { now: 1 });
  return { db, tokenizer, cfg, project };
};

const NIGHT = new Date(2026, 0, 1, 3, 0, 0).getTime();
const NOON = new Date(2026, 0, 1, 13, 0, 0).getTime();

test('ratelimit: the burst is spent before waiting', () => {
  let now = 0;
  const limiter = createRateLimiter({ rpm: 60, burst: 2 }, () => now);
  assert.equal(limiter.take().ok, true);
  assert.equal(limiter.take().ok, true);
  const third = limiter.take();
  assert.equal(third.ok, false);
  assert.ok(third.waitMs >= 1000);
  now += 1000;
  assert.equal(limiter.take().ok, true);
});

test('ratelimit: a successful call reports its attempts', async () => {
  const result = await runWithPolicy(async () => 42, { timeoutMs: 1000 });
  assert.equal(result.ok, true);
  assert.equal(result.value, 42);
  assert.equal(result.attempts, 1);
});

test('ratelimit: transient failures retry and then succeed', async () => {
  let calls = 0;
  const result = await runWithPolicy(
    async () => {
      calls += 1;
      if (calls < 2) throw new Error('flaky');
      return 'ok';
    },
    { retry: { max: 2, baseMs: 1, jitter: 0 }, timeoutMs: 1000, sleepFn: async () => {}, random: () => 0.5 },
  );
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
});

test('ratelimit: a rate-limit response degrades instead of retrying hard', async () => {
  const result = await runWithPolicy(
    async () => {
      throw new RateLimitError('429', { retryAfterMs: 5000 });
    },
    { retry: { max: 3, baseMs: 1, jitter: 0 }, timeoutMs: 1000, sleepFn: async () => {} },
  );
  assert.equal(result.ok, false);
  assert.equal(result.degraded, 'rate_limited');
  assert.equal(result.retryAfterMs, 5000);
  assert.equal(result.attempts, 1);
});

test('ratelimit: a hanging call times out', async () => {
  const result = await runWithPolicy(() => new Promise(() => {}), { timeoutMs: 20 });
  assert.equal(result.ok, false);
  assert.equal(result.degraded, 'timeout');
});

test('scheduler: the night window wraps across midnight', () => {
  const cfg = makeConfig({ scheduler: { night_window: [23, 7] } });
  assert.equal(isHeavyWindow(new Date(2026, 0, 1, 23, 30).getTime(), cfg), true);
  assert.equal(isHeavyWindow(new Date(2026, 0, 1, 2, 0).getTime(), cfg), true);
  assert.equal(isHeavyWindow(new Date(2026, 0, 1, 12, 0).getTime(), cfg), false);
  const cfg2 = makeConfig({ scheduler: { night_window: [2, 6] } });
  assert.equal(isHeavyWindow(NIGHT, cfg2), true);
  assert.equal(isHeavyWindow(NOON, cfg2), false);
});

test('scheduler: the next window start is always in the future', () => {
  const cfg = makeConfig({ scheduler: { night_window: [2, 6] } });
  assert.ok(nextHeavyWindowStart(NOON, cfg) > NOON);
  assert.ok(nextHeavyWindowStart(NIGHT, cfg) > NIGHT);
});

test('scheduler: enqueue is idempotent by dedupe key', () => {
  const { db } = setup();
  const first = enqueue(db, { kind: 'skill_audit', dedupeKey: 'skill_audit:2026-01-01' }, 100);
  const again = enqueue(db, { kind: 'skill_audit', dedupeKey: 'skill_audit:2026-01-01' }, 200);
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM scheduler_task').n, 1);
});

test('scheduler: backlog scan finds unreviewed sessions and repeated demands', async () => {
  const { db, cfg, project, tokenizer } = setup();
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 2, now: 10 });
  bumpSignal(db, cfg, { projectId: project.id, kind: 'demand', key: 'k1', sample: '再帮我跑一次构建', at: 10 });
  bumpSignal(db, cfg, { projectId: project.id, kind: 'demand', key: 'k1', sample: '再帮我跑一次构建', at: 11 });
  bumpSignal(db, cfg, { projectId: project.id, kind: 'demand', key: 'k1', sample: '再帮我跑一次构建', at: 12 });
  const cycle = await runSchedulerCycle({ db, cfg, tokenizer }, { now: NIGHT, forced: true, handlers: {} });
  assert.equal(cycle.status, 'ran');
  const kinds = db.all('SELECT kind FROM scheduler_task').map((row) => row.kind);
  assert.ok(kinds.includes('reflect_session'));
  assert.ok(kinds.includes('skill_candidate'));
  assert.ok(kinds.includes('memory_maintenance'));
  assert.ok(kinds.includes('skill_audit'));
  const created = db.get('SELECT COUNT(*) AS n FROM scheduler_task').n;
  await runSchedulerCycle({ db, cfg, tokenizer }, { now: NIGHT + 1000, forced: true, handlers: {} });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM scheduler_task').n, created);
});

test('scheduler: not due, paused and disabled states short-circuit', async () => {
  const { db, cfg } = setup();
  const first = await runSchedulerCycle({ db, cfg }, { now: NIGHT, forced: false, handlers: {} });
  assert.equal(first.status, 'ran');
  const second = await runSchedulerCycle({ db, cfg }, { now: NIGHT + 1000, forced: false, handlers: {} });
  assert.equal(second.status, 'not-due');
  setPaused(db, true, NIGHT + 2000);
  assert.equal(isPaused(db), true);
  const paused = await runSchedulerCycle({ db, cfg }, { now: NIGHT + 10 * 60_000, forced: true, handlers: {} });
  assert.equal(paused.status, 'paused');
  setPaused(db, false, NIGHT + 3000);
  const disabled = await runSchedulerCycle({ db, cfg: makeConfig({ scheduler: { enabled: false } }) }, { now: NIGHT, forced: true });
  assert.equal(disabled.status, 'disabled');
});

test('scheduler: idle_only defers work to an idle harness', async () => {
  const { db, cfg } = setup({ scheduler: { idle_only: true } });
  const busy = await runSchedulerCycle({ db, cfg }, { now: NIGHT, forced: false, isIdle: false, handlers: {} });
  assert.equal(busy.status, 'waiting-idle');
  const idle = await runSchedulerCycle({ db, cfg }, { now: NIGHT, forced: false, isIdle: true, handlers: {} });
  assert.equal(idle.status, 'ran');
});

test('scheduler: a completed handler marks the task done and audits the trigger', async () => {
  const { db, cfg, project } = setup();
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 1, now: 10 });
  const handlers = {
    reflect_session: async () => ({ ok: true, result: { proposals: [] } }),
  };
  const cycle = await runSchedulerCycle({ db, cfg, tokenizer: makeTokenizer() }, { now: NIGHT, forced: true, handlers });
  assert.equal(cycle.status, 'ran');
  assert.equal(cycle.done, 1);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM scheduler_task WHERE status = 'done'").n, 1);
  const audit = db.get("SELECT * FROM audit WHERE action = 'scheduler.trigger'");
  assert.equal(audit.actor, 'scheduler');
  assert.ok(JSON.parse(audit.meta_json).claimed >= 1);
});

test('scheduler: rate limiting suspends the task without failing the cycle', async () => {
  const { db, cfg, project } = setup();
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 1, now: 10 });
  const handlers = {
    reflect_session: async () => ({ ok: false, degraded: 'rate_limited', retryAfterMs: 120_000 }),
  };
  const cycle = await runSchedulerCycle({ db, cfg, tokenizer: makeTokenizer() }, { now: NIGHT, forced: true, handlers });
  assert.equal(cycle.status, 'ran');
  assert.equal(cycle.deferred, 1);
  assert.equal(cycle.failed, 0);
  const task = db.get('SELECT * FROM scheduler_task');
  assert.equal(task.status, 'pending');
  assert.ok(Number(task.not_before) > NIGHT);
});

test('scheduler: repeated failures stop after max attempts', async () => {
  const { db, cfg } = setup();
  enqueue(db, { kind: 'skill_audit', dedupeKey: 'k', maxAttempts: 1, heavy: 0, priority: 1 }, NIGHT);
  const handlers = {
    skill_audit: async () => ({ ok: false, degraded: 'failed', error: new Error('nope') }),
    memory_maintenance: async () => ({ ok: true }),
    reflect_session: async () => ({ ok: true }),
    skill_candidate: async () => ({ ok: true }),
  };
  const cycle = await runSchedulerCycle({ db, cfg }, { now: NIGHT, forced: true, handlers });
  assert.equal(cycle.failed, 1);
  assert.equal(db.get("SELECT status FROM scheduler_task WHERE dedupe_key = 'k'").status, 'failed');
});

test('scheduler: heavy work waits for the low-peak window', async () => {
  const { db, cfg, project } = setup();
  db.run(
    `INSERT INTO project(id, root, name, first_seen_at, last_seen_at) VALUES (?,?,?,?,?)`,
    'prj_x',
    'C:\\x',
    'x',
    1,
    1,
  );
  const cycle = await runSchedulerCycle({ db, cfg }, { now: NOON, forced: false, handlers: {} });
  assert.equal(cycle.status, 'ran');
  const heavy = db.all('SELECT * FROM scheduler_task WHERE heavy = 1');
  assert.ok(heavy.length >= 1);
  for (const task of heavy) assert.ok(Number(task.not_before) > NOON, `${task.kind} should be deferred`);
  // A forced manual run is allowed to execute heavy work immediately.
  const forced = await runSchedulerCycle(
    { db, cfg },
    { now: NOON, forced: true, handlers: { memory_maintenance: async () => ({ ok: true }) } },
  );
  assert.equal(forced.allowHeavy, true);
});

test('scheduler: the queue survives a cold restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evolve-sched-'));
  const file = join(dir, 'evolve.db');
  try {
    const db1 = openDatabase(file);
    enqueue(db1, { kind: 'skill_audit', dedupeKey: 'persist', heavy: 0 }, 1);
    db1.close();
    const db2 = openDatabase(file);
    assert.equal(db2.get("SELECT COUNT(*) AS n FROM scheduler_task WHERE status = 'pending'").n, 1);
    const claimed = claimTasks(db2, { now: 10, limit: 5, allowHeavy: true });
    assert.equal(claimed.length, 1);
    assert.equal(db2.get('SELECT status FROM scheduler_task').status, 'running');
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scheduler: status reports queue buckets and the last run', async () => {
  const { db, cfg, project } = setup();
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 1, now: 10 });
  await runSchedulerCycle({ db, cfg, tokenizer: makeTokenizer() }, { now: NIGHT, forced: true, handlers: { reflect_session: async () => ({ ok: true }) } });
  const status = schedulerStatus(db, cfg, { now: NIGHT });
  assert.equal(status.enabled, true);
  assert.equal(status.paused, false);
  assert.equal(status.lastRun, NIGHT);
  assert.equal(status.inHeavyWindow, true);
  assert.ok(status.lastRuns.length >= 1);
});

test('reflect: turns accumulate and back a pending reflection', () => {
  const { db, project } = setup();
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 1, now: 10 });
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 2, now: 20 });
  const log = db.get('SELECT * FROM reflect_log WHERE session_id = ?', 's1');
  assert.equal(log.turns, 3);
  assert.equal(log.reflected_turns, 0);
});

test('reflect: distinct failures keep distinct titles and are not re-proposed', () => {
  const { db, cfg, tokenizer, project } = setup({ approval: { lowRiskAuto: true } });
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 4, now: 10 });
  // Two different errors from the same tool. The old title trimmed at the ':',
  // collapsing both into `重复错误：tool` and losing the distinction.
  for (let i = 0; i < 3; i += 1) {
    bumpSignal(db, cfg, { projectId: project.id, sessionId: 's1', kind: 'error', key: 'e-fsedit', sample: 'tool: FS_EDIT_NOT_FOUND', at: 10 + i });
    bumpSignal(db, cfg, { projectId: project.id, sessionId: 's1', kind: 'error', key: 'e-invalid', sample: 'tool: INVALID_ARGS', at: 10 + i });
  }
  const outcome = reflectSession({ db, cfg, tokenizer, now: 20 }, { sessionId: 's1' });
  assert.equal(outcome.proposals.length, 2);
  const titles = db.all("SELECT title FROM memory WHERE kind = 'pitfall'").map((row) => row.title);
  assert.equal(titles.length, 2);
  assert.ok(titles.some((t) => t.includes('FS_EDIT_NOT_FOUND')));
  assert.ok(titles.some((t) => t.includes('INVALID_ARGS')));
  // Rows keep a count so a second reflection can be raised for the same pair
  // without duplicating the memory: the dedupe gate must catch it.
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 1, now: 25 });
  for (let i = 0; i < 3; i += 1) {
    bumpSignal(db, cfg, { projectId: project.id, sessionId: 's1', kind: 'error', key: 'e-fsedit', sample: 'tool: FS_EDIT_NOT_FOUND', at: 26 + i });
  }
  const second = reflectSession({ db, cfg, tokenizer, now: 30 }, { sessionId: 's1' });
  assert.equal(second.proposals.length, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory').n, 2);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM proposal WHERE kind = 'memory_write'").n, 2);
  // The signal is retired, not left for the next patrol to re-propose.
  assert.equal(hotSignals(db, { projectId: project.id, kind: 'error', minCount: 3 }).length, 0);
});

test('reflect: a memory that already exists retires the signal without a proposal', () => {
  const { db, cfg, tokenizer, project } = setup({ approval: { lowRiskAuto: true } });
  // Seed the exact pitfall the reflection would write, as an earlier round did.
  const seeded = remember(db, tokenizer, cfg, {
    projectId: project.id,
    kind: 'pitfall',
    title: '重复错误：tool: FS_EDIT_NOT_FOUND',
    body: 'earlier round',
    now: 5,
  });
  assert.equal(seeded.action, 'created');
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 4, now: 10 });
  for (let i = 0; i < 3; i += 1) {
    bumpSignal(db, cfg, { projectId: project.id, sessionId: 's1', kind: 'error', key: 'e-fsedit', sample: 'tool: FS_EDIT_NOT_FOUND', at: 10 + i });
  }
  const outcome = reflectSession({ db, cfg, tokenizer, now: 20 }, { sessionId: 's1' });
  assert.equal(outcome.proposals.length, 0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM proposal WHERE kind = 'memory_write'").n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory').n, 1);
  assert.equal(hotSignals(db, { projectId: project.id, kind: 'error', minCount: 3 }).length, 0);
});

test('reflect: the dedupe gate treats LIKE metacharacters in an error code literally', () => {
  const { db, cfg, tokenizer, project } = setup({ approval: { lowRiskAuto: true } });
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 4, now: 10 });
  // `FS_EDIT_NOT_FOUND` contains `_`, a single-character LIKE wildcard. Escaped
  // correctly, it must not match an unrelated `FSXEDIT...` row fabricated here.
  for (let i = 0; i < 3; i += 1) {
    bumpSignal(db, cfg, { projectId: project.id, sessionId: 's1', kind: 'error', key: 'e-fsx', sample: 'tool: FSXEDITXNOTXFOUND', at: 10 + i });
  }
  reflectSession({ db, cfg, tokenizer, now: 20 }, { sessionId: 's1' });
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 1, now: 25 });
  for (let i = 0; i < 3; i += 1) {
    bumpSignal(db, cfg, { projectId: project.id, sessionId: 's1', kind: 'error', key: 'e-fsedit', sample: 'tool: FS_EDIT_NOT_FOUND', at: 26 + i });
  }
  const second = reflectSession({ db, cfg, tokenizer, now: 30 }, { sessionId: 's1' });
  assert.equal(second.proposals.length, 1);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM proposal WHERE kind = 'memory_write'").n, 2);
});

test('reflect: repeated errors become one audited pitfall proposal', () => {
  const { db, cfg, tokenizer, project } = setup({ approval: { lowRiskAuto: true } });
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 4, now: 10 });
  for (let i = 0; i < 3; i += 1) {
    bumpSignal(db, cfg, { projectId: project.id, sessionId: 's1', kind: 'error', key: 'bash::exit_1', sample: 'bash: exit code 1', at: 10 + i });
  }
  const outcome = reflectSession({ db, cfg, tokenizer, now: 20 }, { sessionId: 's1' });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.skipped, false);
  assert.equal(outcome.proposals.length, 1);
  const memory = db.get("SELECT * FROM memory WHERE kind = 'pitfall'");
  assert.ok(memory);
  assert.match(memory.title, /重复错误/);
  assert.ok(hotSignals(db, { projectId: project.id, kind: 'error', minCount: 3 }).length === 0);
  // Reflecting again for the same turn count is a no-op.
  const again = reflectSession({ db, cfg, tokenizer, now: 30 }, { sessionId: 's1' });
  assert.equal(again.skipped, true);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory').n, 1);
});

test('reflect: a bare repeated demand without real steps is filtered, not deposited', () => {
  const { db, cfg, tokenizer, project } = setup();
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 1, now: 10 });
  for (let i = 0; i < 3; i += 1) {
    bumpSignal(db, cfg, { projectId: project.id, sessionId: 's1', kind: 'demand', key: 'build-run', sample: '再帮我跑一次构建并检查产物', at: 10 + i });
  }
  const outcome = reflectSession({ db, cfg, tokenizer, now: 20 }, { sessionId: 's1' });
  // No trajectory steps and no aux draft: the placeholder draft must not be
  // deposited, and the demand signal is consumed as filtered.
  assert.equal(outcome.proposals.length, 0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM proposal WHERE kind = 'skill_create'").n, 0);
  assert.equal(hotSignals(db, { projectId: project.id, kind: 'demand', minCount: 3 }).length, 0);
  // The scheduler's skill_candidate handler also refuses the placeholder.
  const handlers = createHandlers({ db, cfg, tokenizer, clock: () => 30 });
  return handlers.skill_candidate({ kind: 'skill_candidate', project_id: project.id, payload: { sample: '再帮我跑一次构建并检查产物' } }, { now: 30 }).then((result) => {
    assert.equal(result.ok, true);
    assert.equal(result.result.skipped, 'no-real-steps');
    assert.equal(db.get("SELECT COUNT(*) AS n FROM proposal WHERE kind = 'skill_create'").n, 0);
  });
});

test('reflect: a trajectory-backed repeated workflow raises one skill draft and dedupes on re-scan', () => {
  const { db, cfg, tokenizer, project } = setup();
  const tracker = createTrajectoryTracker({ db, clock: () => 1000 });
  for (let turn = 1; turn <= 2; turn += 1) {
    tracker.onTurnStart('s1', { turn });
    tracker.onUserMessage('s1', { source: { kind: 'user' }, content: [{ type: 'text', text: '再帮我跑一次构建并检查产物' }] });
    tracker.onToolCall('s1', { callId: `c1_${turn}`, name: 'bash', arguments: '{"command":"npm run build"}', at: 100 });
    tracker.onToolResult('s1', { callId: `c1_${turn}`, name: 'bash', isError: false, at: 150 });
    tracker.onToolCall('s1', { callId: `c2_${turn}`, name: 'read', arguments: '{"path":"dist/index.js"}', at: 200 });
    tracker.onToolResult('s1', { callId: `c2_${turn}`, name: 'read', isError: false, at: 250 });
    tracker.onTurnEnd('s1', { projectId: project.id, turn, reason: { kind: 'completed' }, now: 1000 + turn * 100 });
  }
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 2, now: 2000 });
  const outcome = reflectSession({ db, cfg, tokenizer, now: 2000 }, { sessionId: 's1' });
  assert.equal(outcome.proposals.length, 1);
  const proposal = db.get("SELECT * FROM proposal WHERE kind = 'skill_create'");
  assert.equal(proposal.status, 'pending');
  const payload = JSON.parse(proposal.payload_json);
  assert.match(payload.content, /When to use/);
  // The scheduler's skill_candidate handler sees no observed steps for the
  // bare demand sample, so it refuses the placeholder instead of stacking a
  // second copy of the already-open proposal.
  const handlers = createHandlers({ db, cfg, tokenizer, clock: () => 30 });
  return handlers.skill_candidate({ kind: 'skill_candidate', project_id: project.id, payload: { sample: '再帮我跑一次构建并检查产物' } }, { now: 30 }).then((result) => {
    assert.equal(result.ok, true);
    assert.equal(result.result.skipped, 'no-real-steps');
    assert.equal(db.get("SELECT COUNT(*) AS n FROM proposal WHERE kind = 'skill_create'").n, 1);
  });
});

test('reflect: maintenance merges near-duplicate memories into a proposal', () => {
  const { db, cfg, tokenizer, project } = setup({ memory: { mergeSimilarity: 0.5 } });
  const shared = 'powershell 脚本启动本地服务并等待端口就绪后继续';
  remember(db, tokenizer, cfg, { projectId: project.id, title: '部署流程记录一', body: shared, now: 1 });
  remember(db, tokenizer, cfg, { projectId: project.id, title: '另外一条备注', body: shared, now: 2 });
  assert.equal(listMemories(db, project.id).length, 2);
  const merges = proposeMerges({ db, cfg, tokenizer, now: 5 }, { projectId: project.id });
  assert.equal(merges.length, 1);
  const proposal = db.get("SELECT * FROM proposal WHERE kind = 'memory_merge'");
  assert.equal(proposal.status, 'pending');
  assert.equal(listMemories(db, project.id).length, 2);
});

test('reflect: skill audit findings become review proposals once', () => {
  const { db, cfg, project } = setup();
  saveSkill(db, cfg, {
    name: 'noisy-skill',
    description: 'x',
    whenToUse: '',
    content: ['1. step', '1. step', '1. step', '1. step'].join('\n'),
    projectId: project.id,
    actor: 'user',
    now: 1,
  });
  const first = proposeSkillReviews({ db, cfg, now: 5 }, { projectId: project.id });
  assert.equal(first.length, 1);
  const second = proposeSkillReviews({ db, cfg, now: 6 }, { projectId: project.id });
  assert.equal(second.length, 0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM proposal WHERE kind = 'skill_review'").n, 1);
});

test('reflect: the memory_maintenance handler runs the lifecycle', async () => {
  const { db, cfg, tokenizer, project } = setup({ memory: { staleAfterDays: 1, archiveAfterDays: 5 } });
  remember(db, tokenizer, cfg, { projectId: project.id, title: '旧记忆', body: 'x', now: 1 });
  const handlers = createHandlers({ db, cfg, tokenizer, clock: () => 10 * 86_400_000 });
  const outcome = await handlers.memory_maintenance({ kind: 'memory_maintenance', project_id: project.id, target: project.id }, { now: 10 * 86_400_000 });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.result.lifecycle.staled, 1);
});

test('reflect: reflectSessionWithAux uses aux synthesis and falls back when degraded', async () => {
  const { db, cfg, tokenizer, project } = setup();
  noteTurn(db, { sessionId: 's_aux', projectId: project.id, turns: 3, now: 10 });
  for (let i = 0; i < 3; i += 1) {
    bumpSignal(db, cfg, { projectId: project.id, sessionId: 's_aux', kind: 'demand', key: 'deploy-hap', sample: '打包发布 HAP', at: 10 + i });
    bumpSignal(db, cfg, { projectId: project.id, sessionId: 's_aux', kind: 'error', key: 'hvigor::enoent', sample: 'hvigor: ENOENT java', at: 10 + i });
  }
  const aux = {
    available: true,
    async draftSkill() {
      return {
        ok: true,
        draft: { description: '打包 HAP 流程', whenToUse: '构建 HarmonyOS 包时', steps: ['检查 JAVA_HOME', '执行 assembleHap'] },
      };
    },
    async summarizePitfall() {
      return { ok: false, degraded: 'rate_limited', pitfall: null };
    },
  };
  const outcome = await reflectSessionWithAux({ db, cfg, tokenizer, aux, now: 50 }, { sessionId: 's_aux' });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.proposals.length, 2);
  const skillProp = db.get("SELECT payload_json FROM proposal WHERE kind = 'skill_create'");
  const pitfallProp = db.get("SELECT payload_json FROM proposal WHERE kind = 'memory_write'");
  assert.match(skillProp.payload_json, /检查 JAVA_HOME/);
  assert.match(pitfallProp.payload_json, /重复错误/);
});

test('signals: fuzzy demand clustering accumulates paraphrased repeated requests', () => {
  const { db, tokenizer, cfg, project } = setup();
  const first = bumpSignal(db, cfg, { projectId: project.id, kind: 'demand', key: 'k1', sample: '帮我打包发布 HAP 测试包', tokenizer, at: 10 });
  const second = bumpSignal(db, cfg, { projectId: project.id, kind: 'demand', key: 'k2', sample: '再帮我打包发布 HAP 测试包', tokenizer, at: 20 });
  const third = bumpSignal(db, cfg, { projectId: project.id, kind: 'demand', key: 'k3', sample: '打包发布 HAP 测试包到真机', tokenizer, at: 30 });
  assert.equal(first.count, 1);
  assert.equal(second.count, 2);
  assert.equal(third.count, 3);
  const hot = hotSignals(db, { projectId: project.id, kind: 'demand', minCount: 3 });
  assert.equal(hot.length, 1);
});

test('reflect: proposeMerges links numeric contradictions via markConflict', () => {
  const { db, cfg, tokenizer, project } = setup();
  const a = remember(db, tokenizer, cfg, { projectId: project.id, kind: 'env', title: '出图服务监听端口配置', body: '默认端口 8188 启动', now: 1 });
  const b = remember(db, tokenizer, cfg, { projectId: project.id, kind: 'env', title: '出图服务端口说明', body: '本地调试端口 8189', now: 2 });
  proposeMerges({ db, cfg, tokenizer, now: 10 }, { projectId: project.id });
  const link = db.get("SELECT * FROM memory_link WHERE rel = 'contradicts'");
  assert.ok(link, 'conflicting numbers on overlapping topic must be linked');
  assert.ok([a.memory.id, b.memory.id].includes(link.from_id));
});

test('skills: autoCreate.requireApproval keeps skill_create pending even under approval mode none', () => {
  const { db, cfg, tokenizer, project } = setup({ approval: { mode: 'none' } });
  const tracker = createTrajectoryTracker({ db, clock: () => 1000 });
  for (let turn = 1; turn <= 2; turn += 1) {
    tracker.onTurnStart('s1', { turn });
    tracker.onUserMessage('s1', { source: { kind: 'user' }, content: [{ type: 'text', text: '再帮我跑一次构建并检查产物' }] });
    tracker.onToolCall('s1', { callId: `c1_${turn}`, name: 'bash', arguments: '{"command":"npm run build"}', at: 100 });
    tracker.onToolResult('s1', { callId: `c1_${turn}`, name: 'bash', isError: false, at: 150 });
    tracker.onToolCall('s1', { callId: `c2_${turn}`, name: 'read', arguments: '{"path":"dist/index.js"}', at: 200 });
    tracker.onToolResult('s1', { callId: `c2_${turn}`, name: 'read', isError: false, at: 250 });
    tracker.onTurnEnd('s1', { projectId: project.id, turn, reason: { kind: 'completed' }, now: 1000 + turn * 100 });
  }
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 2, now: 2000 });
  reflectSession({ db, cfg, tokenizer, now: 2000 }, { sessionId: 's1' });
  const proposal = db.get("SELECT * FROM proposal WHERE kind = 'skill_create'");
  assert.ok(proposal, 'a trajectory-backed workflow must still raise a draft');
  // requireApproval overrides the auto-apply of approval mode none.
  assert.equal(proposal.status, 'pending');
});

test('skills: maxActive proposes the longest-unused skills for stale beyond the cap', () => {
  const { db, cfg, project } = setup({ skills: { maxActive: 1 } });
  saveSkill(db, cfg, { name: 'recent-skill', description: 'recent', whenToUse: 'When doing recent work', content: '# Recent\n1. Step one\n2. Step two', projectId: project.id, actor: 'user', now: 2 });
  saveSkill(db, cfg, { name: 'old-skill', description: 'old', whenToUse: 'When doing old work', content: '# Old\n1. Step one\n2. Step two', projectId: project.id, actor: 'user', now: 1 });
  const proposals = proposeSkillReviews({ db, cfg, now: 5 }, { projectId: project.id });
  const overCapacity = proposals.find((p) => p.reasons.includes('over-capacity'));
  assert.ok(overCapacity, 'the skill beyond maxActive must be proposed for stale');
  assert.equal(overCapacity.skill, 'old-skill');
});
