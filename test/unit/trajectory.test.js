import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb, makeTokenizer, makeConfig, ROOT } from '../helpers.js';
import { ensureProject } from '../../src/memory.js';
import { noteTurn, reflectSession, reflectSessionWithAux } from '../../src/reflect.js';
import {
  buildToolSignature,
  createTrajectoryTracker,
  extractRecoveries,
  extractUserPayload,
  mineRecoveryPitfalls,
  mineTrajectoryPatterns,
  replaySessionEvents,
  summarizeToolArgs,
  trajectoryStats,
} from '../../src/trajectory.js';

const setup = (overrides = {}) => {
  const db = makeDb();
  const tokenizer = makeTokenizer();
  const cfg = makeConfig(overrides);
  const project = ensureProject(db, ROOT, { now: 1 });
  return { db, tokenizer, cfg, project };
};

test('trajectory: summarizeToolArgs extracts target safely and skips secret keys', () => {
  assert.equal(summarizeToolArgs('read', '{"path":"src/index.js"}'), 'src/index.js');
  assert.equal(summarizeToolArgs('bash', '{"command":"npm test"}'), 'npm test');
  assert.equal(summarizeToolArgs('auth', '{"apiKey":"sk-secret"}'), '');
});

test('trajectory: extractUserPayload ignores synthetic injections when source.kind !== user', () => {
  const human = extractUserPayload({ source: { kind: 'user' }, content: [{ type: 'text', text: '帮我跑测试' }] });
  assert.equal(human.isHuman, true);
  assert.equal(human.text, '帮我跑测试');

  const injected = extractUserPayload({ source: { kind: 'repeat-tool-reminder' }, content: [{ type: 'text', text: 'repeated tool warning' }] });
  assert.equal(injected.isHuman, false);
});

test('trajectory: buildToolSignature collapses consecutive repeats and ignores evolve_* tools', () => {
  const sig = buildToolSignature([
    { name: 'evolve_recall' },
    { name: 'read' },
    { name: 'read' },
    { name: 'edit' },
    { name: 'bash' },
    { name: 'evolve_remember' },
  ]);
  assert.equal(sig, 'read->edit->bash');
});

test('trajectory: extractRecoveries pairs failed tool call with subsequent successful fix', () => {
  const rec = extractRecoveries([
    { name: 'bash', target: 'hvigorw assembleHap', ok: false, errorCode: 'ENOENT', errorReason: 'missing java' },
    { name: 'read', target: 'package.json', ok: true },
    { name: 'bash', target: 'JAVA_HOME=jbr hvigorw', ok: true },
  ]);
  assert.equal(rec.length, 1);
  assert.equal(rec[0].failedTool, 'bash');
  assert.equal(rec[0].failedReason, 'ENOENT');
  assert.equal(rec[0].recoveryTool, 'read');
});

test('trajectory: tracker persists turns, mines recovery pitfalls and trajectory skills', async () => {
  const { db, tokenizer, cfg, project } = setup({ approval: { lowRiskAuto: true } });
  const tracker = createTrajectoryTracker({ db, clock: () => 1000 });

  // Simulate 2 completed turns with the same workflow + recovery from ENOENT
  for (let turn = 1; turn <= 2; turn += 1) {
    tracker.onTurnStart('s1', { turn });
    tracker.onUserMessage('s1', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Build and verify HarmonyOS HAP' }] });
    tracker.onToolCall('s1', { callId: `c1_${turn}`, name: 'read', arguments: '{"path":"hvigorfile.ts"}', at: 100 });
    tracker.onToolResult('s1', { callId: `c1_${turn}`, name: 'read', isError: false, at: 150 });
    tracker.onToolCall('s1', { callId: `c2_${turn}`, name: 'bash', arguments: '{"command":"hvigorw assembleHap"}', at: 200 });
    tracker.onToolResult('s1', { callId: `c2_${turn}`, name: 'bash', isError: true, error: { code: 'ENOENT', reason: 'java missing' }, at: 250 });
    tracker.onToolCall('s1', { callId: `c3_${turn}`, name: 'edit', arguments: '{"path":"env.ps1"}', at: 300 });
    tracker.onToolResult('s1', { callId: `c3_${turn}`, name: 'edit', isError: false, at: 350 });
    tracker.onToolCall('s1', { callId: `c4_${turn}`, name: 'bash', arguments: '{"command":"hvigorw assembleHap"}', at: 400 });
    tracker.onToolResult('s1', { callId: `c4_${turn}`, name: 'bash', isError: false, at: 500 });
    tracker.onAssistantMessage('s1', 'HAP built successfully');
    tracker.onTurnEnd('s1', {
      projectId: project.id,
      turn,
      reason: { kind: 'completed' },
      statsSnapshot: { llmMs: turn * 1000, toolMs: turn * 250, steps: turn * 3 },
      now: 1000 + turn * 100,
    });
  }
  tracker.onFeedback('s1', { rating: 'positive', note: 'Worked cleanly' });

  const stats = trajectoryStats(db, { projectId: project.id });
  assert.equal(stats.totalTurns, 2);
  assert.equal(stats.completedTurns, 2);
  assert.equal(stats.positiveFeedback, 1);
  assert.equal(stats.topWorkflows[0].toolSig, 'read->bash->edit->bash');

  const pitfalls = mineRecoveryPitfalls(db, { projectId: project.id });
  assert.equal(pitfalls.length, 1);
  assert.match(pitfalls[0].title, /bash.*ENOENT.*edit/);

  const patterns = mineTrajectoryPatterns(db, { projectId: project.id, minRepeat: 2 });
  assert.equal(patterns.length, 1);
  assert.ok(patterns[0].steps.some((s) => s.includes('hvigorfile.ts')));

  // Reflect now distils both the recovery pitfall and trajectory skill draft
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 2, now: 2000 });
  const outcome = reflectSession({ db, cfg, tokenizer, now: 2000 }, { sessionId: 's1' });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.signals.recoveries, 1);
  assert.equal(outcome.signals.trajectories, 1);

  const pitfallMem = db.get("SELECT * FROM memory WHERE kind = 'pitfall'");
  assert.ok(pitfallMem);
  assert.match(pitfallMem.body, /edit \(env\.ps1\)/);

  const skillProp = db.get("SELECT * FROM proposal WHERE kind = 'skill_create'");
  assert.ok(skillProp);
  assert.match(skillProp.payload_json, /hvigorfile\.ts/);

  // Re-running reflection does not duplicate already distilled traces
  noteTurn(db, { sessionId: 's1', projectId: project.id, turns: 1, now: 3000 });
  const second = await reflectSessionWithAux({ db, cfg, tokenizer, now: 3000 }, { sessionId: 's1' });
  assert.equal(second.proposals.length, 0);
});

test('trajectory: replaySessionEvents backfills historical DSH events into turn_trace', () => {
  const { db, project } = setup();
  const tracker = createTrajectoryTracker({ db });
  const saved = replaySessionEvents(tracker, {
    sessionId: 'hist_1',
    projectId: project.id,
    events: [
      { type: 'turn/start', ts: 10, data: { turn: 1 } },
      { type: 'user/message', ts: 11, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect config' }] } },
      { type: 'tool/call', ts: 12, data: { turn: 1, callId: 'c1', name: 'read', arguments: '{"path":"package.json"}' } },
      { type: 'tool/result', ts: 22, data: { turn: 1, message: { callId: 'c1', toolName: 'read', isError: false } } },
      { type: 'tool/call', ts: 25, data: { turn: 1, callId: 'c2', name: 'edit', arguments: '{"path":"package.json"}' } },
      { type: 'tool/result', ts: 35, data: { turn: 1, message: { callId: 'c2', toolName: 'edit', isError: false } } },
      { type: 'turn/end', ts: 40, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'feedback/message-put', ts: 50, data: { item: { rating: 'positive', note: 'Great' } } },
    ],
  });
  assert.equal(saved, 1);
  const row = db.get('SELECT * FROM turn_trace WHERE session_id = ?', 'hist_1');
  assert.equal(row.tool_sig, 'read->edit');
  assert.equal(row.feedback_rating, 'positive');
});

test('trajectory: a single positively-rated turn is not enough to mine a skill pattern', () => {
  const { db, project } = setup();
  const tracker = createTrajectoryTracker({ db, clock: () => 1000 });
  tracker.onTurnStart('s1', { turn: 1 });
  tracker.onUserMessage('s1', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Build the HAP package' }] });
  tracker.onToolCall('s1', { callId: 'c1', name: 'bash', arguments: '{"command":"hvigorw assembleHap"}', at: 100 });
  tracker.onToolResult('s1', { callId: 'c1', name: 'bash', isError: false, at: 150 });
  tracker.onToolCall('s1', { callId: 'c2', name: 'read', arguments: '{"path":"build.gradle"}', at: 200 });
  tracker.onToolResult('s1', { callId: 'c2', name: 'read', isError: false, at: 250 });
  tracker.onTurnEnd('s1', { projectId: project.id, turn: 1, reason: { kind: 'completed' }, now: 300 });
  tracker.onFeedback('s1', { rating: 'positive' });
  // One occurrence, however positive, must not become a reusable skill.
  const patterns = mineTrajectoryPatterns(db, { projectId: project.id, minRepeat: 2 });
  assert.equal(patterns.length, 0);
});

test('trajectory: bare tool names without targets do not qualify as skill steps', () => {
  const { db, project } = setup();
  const tracker = createTrajectoryTracker({ db, clock: () => 1000 });
  for (let turn = 1; turn <= 2; turn += 1) {
    tracker.onTurnStart('s1', { turn });
    tracker.onUserMessage('s1', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run the pipeline' }] });
    tracker.onToolCall('s1', { callId: `c1_${turn}`, name: 'run_code', arguments: '{}', at: 100 });
    tracker.onToolResult('s1', { callId: `c1_${turn}`, name: 'run_code', isError: false, at: 150 });
    tracker.onToolCall('s1', { callId: `c2_${turn}`, name: 'tool', arguments: '{}', at: 200 });
    tracker.onToolResult('s1', { callId: `c2_${turn}`, name: 'tool', isError: false, at: 250 });
    tracker.onTurnEnd('s1', { projectId: project.id, turn, reason: { kind: 'completed' }, now: 1000 + turn * 100 });
  }
  // Repeated, but the steps carry no targets: a trace dump, not a procedure.
  const patterns = mineTrajectoryPatterns(db, { projectId: project.id, minRepeat: 2 });
  assert.equal(patterns.length, 0);
});

test('trajectory: question-shaped prompts are not mined as workflows', () => {
  const { db, project } = setup();
  const tracker = createTrajectoryTracker({ db, clock: () => 1000 });
  for (let turn = 1; turn <= 2; turn += 1) {
    tracker.onTurnStart('s1', { turn });
    tracker.onUserMessage('s1', { source: { kind: 'user' }, content: [{ type: 'text', text: '哪个模型更适合写代码？' }] });
    tracker.onToolCall('s1', { callId: `c1_${turn}`, name: 'bash', arguments: '{"command":"echo hi"}', at: 100 });
    tracker.onToolResult('s1', { callId: `c1_${turn}`, name: 'bash', isError: false, at: 150 });
    tracker.onToolCall('s1', { callId: `c2_${turn}`, name: 'read', arguments: '{"path":"a.txt"}', at: 200 });
    tracker.onToolResult('s1', { callId: `c2_${turn}`, name: 'read', isError: false, at: 250 });
    tracker.onTurnEnd('s1', { projectId: project.id, turn, reason: { kind: 'completed' }, now: 1000 + turn * 100 });
  }
  const patterns = mineTrajectoryPatterns(db, { projectId: project.id, minRepeat: 2 });
  assert.equal(patterns.length, 0);
});
