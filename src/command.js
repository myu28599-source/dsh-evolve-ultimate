/**
 * Human-facing slash command: keyboard-first approval without any GUI.
 *
 *   /evolve               → numbered queue
 *   /evolve 1             → approve #1 (same as /evolve approve 1)
 *   /evolve approve 1|id  → approve
 *   /evolve reject 2      → reject
 *   /evolve rollback 3    → undo an applied proposal
 *   /evolve status        → health snapshot
 *   /evolve scheduler …   → status | run | pause | resume
 *   /evolve sync …        → status | push | pull | rollback
 */
import { getProposal, numberedQueue, rejectProposal, rollbackProposal } from './proposal.js';
import { approveProposal } from './proposal.js';
import { syncOnce, syncStatus } from './sync.js';

export const ACTIONS = ['list', 'approve', 'reject', 'rollback', 'status', 'scheduler', 'sync', 'help'];

/** Parse one `/evolve` line. A bare number is treated as `approve <n>`. */
export function parseEvolveInput(rawInput) {
  const tokens = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { action: 'list', arg: null, sub: null };
  const [head, ...rest] = tokens;
  if (/^\d+$/.test(head)) return { action: 'approve', arg: head, sub: null };
  const action = head.toLowerCase();
  if (!ACTIONS.includes(action)) return { action: 'help', arg: null, sub: null, unknown: head };
  if (action === 'scheduler' || action === 'sync') {
    return { action, arg: null, sub: (rest[0] ?? 'status').toLowerCase() };
  }
  return { action, arg: rest[0] ?? null, sub: null };
}

const RISK_MARK = { high: '!!', medium: '!', low: '·' };

/** Render the numbered queue as transcript text. */
export function formatQueue(rows, { now = Date.now() } = {}) {
  if (rows.length === 0) return '待批队列为空。';
  const lines = rows.map((row) => {
    const mark = RISK_MARK[row.risk] ?? '·';
    return `${row.index}. ${mark} [${row.risk}] ${row.summary}  (${row.id}${row.ageMinutes ? `, ${row.ageMinutes}m` : ''})`;
  });
  lines.push('');
  lines.push('批准 /evolve 1 · 拒绝 /evolve reject 1 · 撤销 /evolve rollback 1（编号=最近已应用）');
  return lines.join('\n');
}

export function formatStatus(status) {
  const counts = status.counts ?? {};
  return [
    `dataDir: ${status.dataDir ?? '?'}`,
    `schema: ${status.schemaVersion} · tokenizer: ${status.tokenizer?.kind} (${status.tokenizer?.reason})`,
    `memories: ${counts.memories} (本工程 ${counts.project_memories}) · skills: ${counts.skills} · pending: ${counts.pending} · audit: ${counts.audit_rows}`,
    `ledger: in=${status.ledger?.inputTokens} out=${status.ledger?.outputTokens} cacheRead=${status.ledger?.cacheReadTokens}`,
    `aux: ${status.config?.auxModel} · 注入预算 ${status.config?.injectChars} 字符 · 审批 ${status.config?.approvalMode}`,
    `sync: ${status.sync?.enabled ? `${status.sync.backend} (open conflicts ${status.sync.openConflicts})` : 'off'} · scheduler: ${status.scheduler?.enabled ? `${status.scheduler.intervalMinutes}m${status.scheduler.paused ? ' (paused)' : ''}` : 'off'}`,
  ].join('\n');
}

export function formatScheduler(s) {
  const buckets = Object.entries(s.tasksByStatus ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  return [
    `scheduler: ${s.enabled ? 'enabled' : 'disabled'}${s.paused ? ' (paused)' : ''} · interval ${s.intervalMinutes}m · night window ${JSON.stringify(s.nightWindow)} · in window: ${s.inHeavyWindow}`,
    `queue: ${buckets || 'empty'}`,
    `last run: ${s.lastRun ? new Date(s.lastRun).toISOString() : 'never'}${s.reason ? ` (${s.reason})` : ''}`,
  ].join('\n');
}

export function formatSync(s) {
  return [
    `sync: ${s.enabled ? s.backend : 'off'} · policy ${s.conflictPolicy} · open conflicts ${s.openConflicts}`,
    s.state ? `last push ${s.state.last_push_at ? new Date(s.state.last_push_at).toISOString() : 'never'} · last pull ${s.state.last_pull_at ? new Date(s.state.last_pull_at).toISOString() : 'never'}` : 'never synced',
    ...(s.conflicts ?? []).slice(0, 10).map((row) => `- ${row.id} ${row.kind}/${row.entity_id} ${row.status}`),
  ].join('\n');
}

/**
 * Build the command definition. Kept separate from `apply` so the parsing and
 * formatting can be unit tested without a Harness.
 */
export function createEvolveCommand({ db, cfg, tokenizer, clock = () => Date.now(), engine }) {
  /** Numbers resolve against the pending queue (what `/evolve` prints). */
  const resolvePending = (arg) => {
    if (!arg) return null;
    if (!/^\d+$/.test(arg)) return getProposal(db, arg);
    const rows = numberedQueue(db, { projectId: null, limit: 200 });
    const row = rows.find((entry) => entry.index === Number(arg));
    return row ? getProposal(db, row.id) : null;
  };

  /** Rollback numbers resolve against applied proposals, newest first. */
  const resolveApplied = (arg) => {
    if (!arg) return null;
    if (!/^\d+$/.test(arg)) return getProposal(db, arg);
    const rows = db.all(
      "SELECT id FROM proposal WHERE status = 'applied' ORDER BY applied_at DESC, created_at DESC LIMIT 200",
    );
    const row = rows[Number(arg) - 1];
    return row ? getProposal(db, row.id) : null;
  };

  return {
    name: 'evolve',
    description: '审批队列与状态（编号可用）：/evolve [approve|reject|rollback] [编号|id]',
    input: { hint: '回车=队列 · 数字=批准 · reject 2 · rollback 2 · status · scheduler · sync' },
    async handler(invocation) {
      const { action, arg, sub, unknown } = parseEvolveInput(invocation?.rawInput);
      const now = clock();
      try {
        switch (action) {
          case 'list':
            return { kind: 'success', text: formatQueue(numberedQueue(db, { projectId: null, limit: 20 }), { now }) };
          case 'approve': {
            const proposal = resolvePending(arg);
            if (!proposal) return { kind: 'error', text: `找不到提案 ${arg ?? ''}`.trim() };
            const result = approveProposal(db, cfg, proposal.id, { actor: 'user', note: 'slash command', now }, { tokenizer });
            return { kind: 'success', text: `已应用 ${proposal.kind} (${proposal.id})` + (result.applied?.skill ? ` · skill=${result.applied.skill}` : '') };
          }
          case 'reject': {
            const proposal = resolvePending(arg);
            if (!proposal) return { kind: 'error', text: `找不到提案 ${arg ?? ''}`.trim() };
            rejectProposal(db, proposal.id, { actor: 'user', note: 'slash command', now });
            return { kind: 'success', text: `已拒绝 ${proposal.kind} (${proposal.id})` };
          }
          case 'rollback': {
            const proposal = resolveApplied(arg);
            if (!proposal) return { kind: 'error', text: `找不到已应用的提案 ${arg ?? ''}`.trim() };
            const result = rollbackProposal(db, cfg, proposal.id, { actor: 'user', now, tokenizer });
            return { kind: 'success', text: `已回滚 ${proposal.kind} (${proposal.id}) · ${result.report.reverted.join(', ')}` };
          }
          case 'status':
            return { kind: 'success', text: formatStatus(engine.status()) };
          case 'scheduler': {
            if (sub === 'run') {
              const result = await engine.scheduler.run({ forced: true, isIdle: true, reason: 'command' });
              return { kind: 'success', text: `巡检完成：${result.status} · done=${result.done ?? 0} deferred=${result.deferred ?? 0} failed=${result.failed ?? 0}` };
            }
            if (sub === 'pause') return { kind: 'success', text: `scheduler 已暂停: ${engine.scheduler.pause()}` };
            if (sub === 'resume') return { kind: 'success', text: `scheduler 已恢复: ${engine.scheduler.resume()}` };
            return { kind: 'success', text: formatScheduler(engine.scheduler.status()) };
          }
          case 'sync': {
            if (sub === 'push' || sub === 'pull' || sub === 'rollback') {
              const summary = syncOnce({ db, cfg, tokenizer, dir: engine.syncDir, now, direction: sub === 'rollback' ? 'pull' : sub });
              return { kind: summary.ok ? 'success' : 'error', text: `sync ${sub}: ${JSON.stringify(summary)}` };
            }
            return { kind: 'success', text: formatSync(syncStatus(db, cfg)) };
          }
          default:
            return {
              kind: 'success',
              text: [
                unknown ? `未知子命令: ${unknown}` : 'Evolve 命令',
                '/evolve               列出待批队列',
                '/evolve 1             批准 #1',
                '/evolve reject 2      拒绝 #2',
                '/evolve rollback 3    撤销 #3',
                '/evolve status        健康快照',
                '/evolve scheduler     巡检状态（run/pause/resume 可选）',
                '/evolve sync          同步状态（push/pull/rollback 可选）',
              ].join('\n'),
            };
        }
      } catch (error) {
        return { kind: 'error', text: `evolve: ${error?.message ?? error}` };
      }
    },
  };
}
