/**
 * Pending-approval digest: the numbers behind the conversation dock inbox
 * and the panel's reminder summary. Pure read over the proposal queue —
 * "overdue" and "escalated" are derived from waiting time and risk, never
 * stored, so the digest can never disagree with the queue itself.
 */
import { listProposals, summarize } from './proposal.js';

/**
 * @returns {{total:number, byKind:object, oldestAgeMs:number, overdueCount:number,
 *            escalated:boolean, items:Array}} digest of the pending queue.
 */
export function pendingDigest(db, { now = Date.now(), staleAfterHours = 48, escalateAfterDays = 7, limit = 5 } = {}) {
  const rows = listProposals(db, { status: ['pending'], limit: 200, projectId: null });
  const staleMs = Math.max(1, Number(staleAfterHours) || 48) * 3_600_000;
  const escalateMs = Math.max(1, Number(escalateAfterDays) || 7) * 86_400_000;
  const byKind = {};
  let oldestAgeMs = 0;
  let overdueCount = 0;
  let hasHigh = false;
  const items = rows.map((row, index) => {
    const ageMs = Math.max(0, now - Number(row.created_at));
    byKind[row.kind] = (byKind[row.kind] ?? 0) + 1;
    if (ageMs > oldestAgeMs) oldestAgeMs = ageMs;
    if (ageMs > staleMs) overdueCount += 1;
    if (row.risk === 'high') hasHigh = true;
    return {
      index: index + 1,
      id: row.id,
      kind: row.kind,
      risk: row.risk,
      summary: summarize(row),
      ageMs,
      ageMinutes: Math.round(ageMs / 60_000),
    };
  });
  return {
    total: rows.length,
    byKind,
    oldestAgeMs,
    overdueCount,
    escalated: rows.length > 0 && (hasHigh || oldestAgeMs > escalateMs),
    items: items.slice(0, limit),
  };
}
