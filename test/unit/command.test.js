import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEvolveInput, formatQueue, formatStatus, formatScheduler, formatSync } from '../../src/command.js';

test('command: a bare line lists, a bare number approves', () => {
  assert.deepEqual(parseEvolveInput(''), { action: 'list', arg: null, sub: null });
  assert.deepEqual(parseEvolveInput('   '), { action: 'list', arg: null, sub: null });
  assert.deepEqual(parseEvolveInput('1'), { action: 'approve', arg: '1', sub: null });
  assert.deepEqual(parseEvolveInput('  12  '), { action: 'approve', arg: '12', sub: null });
});

test('command: explicit verbs and ids parse', () => {
  assert.deepEqual(parseEvolveInput('approve 3'), { action: 'approve', arg: '3', sub: null });
  assert.deepEqual(parseEvolveInput('reject prp_abc'), { action: 'reject', arg: 'prp_abc', sub: null });
  assert.deepEqual(parseEvolveInput('rollback 2'), { action: 'rollback', arg: '2', sub: null });
  assert.deepEqual(parseEvolveInput('status'), { action: 'status', arg: null, sub: null });
});

test('command: sub-actions default to status', () => {
  assert.deepEqual(parseEvolveInput('scheduler'), { action: 'scheduler', arg: null, sub: 'status' });
  assert.deepEqual(parseEvolveInput('scheduler run'), { action: 'scheduler', arg: null, sub: 'run' });
  assert.deepEqual(parseEvolveInput('sync push'), { action: 'sync', arg: null, sub: 'push' });
});

test('command: unknown verbs fall back to help', () => {
  const parsed = parseEvolveInput('drop-everything');
  assert.equal(parsed.action, 'help');
  assert.equal(parsed.unknown, 'drop-everything');
});

test('command: the queue renders numbers, risk marks and hints', () => {
  const text = formatQueue([
    { index: 1, risk: 'high', summary: 'skill_update: x', id: 'prp_1', ageMinutes: 3 },
    { index: 2, risk: 'low', summary: 'memory_archive: y', id: 'prp_2', ageMinutes: 0 },
  ]);
  assert.match(text, /^1\. !! \[high\] skill_update: x/);
  assert.match(text, /2\. · \[low\] memory_archive: y/);
  assert.match(text, /\/evolve 1/);
  assert.match(text, /reject 1/);
  assert.equal(formatQueue([]), '待批队列为空。');
});

test('command: status, scheduler and sync render without throwing on partial input', () => {
  const status = formatStatus({
    dataDir: 'C:\\x',
    schemaVersion: '2',
    tokenizer: { kind: 'jieba', reason: 'ok' },
    counts: { memories: 3, project_memories: 2, skills: 1, pending: 2, audit_rows: 9 },
    ledger: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 7 },
    config: { auxModel: 'agnes/agnes-3.0-flash', injectChars: 1200, approvalMode: 'tiered' },
    sync: { enabled: false },
    scheduler: { enabled: true, intervalMinutes: 45, paused: false },
  });
  assert.match(status, /schema: 2/);
  assert.match(status, /pending: 2/);
  assert.match(status, /sync: off/);

  const scheduler = formatScheduler({
    enabled: true,
    paused: false,
    intervalMinutes: 45,
    nightWindow: [2, 6],
    inHeavyWindow: true,
    tasksByStatus: { pending: 2, done: 5 },
    lastRun: 1_700_000_000_000,
  });
  assert.match(scheduler, /interval 45m/);
  assert.match(scheduler, /pending=2/);

  const sync = formatSync({ enabled: false, backend: 'none', conflictPolicy: 'version-first', openConflicts: 0, state: null, conflicts: [] });
  assert.match(sync, /sync: off/);
  assert.match(sync, /never synced/);
});

test('command: recall, audit and pin parse cleanly', () => {
  assert.deepEqual(parseEvolveInput('recall 端口 8188'), { action: 'recall', arg: '端口 8188', sub: null });
  assert.deepEqual(parseEvolveInput('audit 15'), { action: 'audit', arg: '15', sub: null });
  assert.deepEqual(parseEvolveInput('pin mem_123'), { action: 'pin', arg: 'mem_123', sub: null });
  assert.deepEqual(parseEvolveInput('unpin my-skill'), { action: 'unpin', arg: 'my-skill', sub: null });
  assert.deepEqual(parseEvolveInput('sync resolve cfl_1 keep-local'), { action: 'sync', arg: 'cfl_1', sub: 'resolve' });
});
