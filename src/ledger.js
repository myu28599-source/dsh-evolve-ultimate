/**
 * Observation layer: a local token ledger plus deterministic tool-output
 * compression.
 *
 * `tools/post-execute` is the only place the engine touches model-visible
 * text, and it records both the original and the delivered size so the saving
 * is auditable rather than assumed.
 */

/** Head/middle/tail compression that keeps the evidence edges intact. */
export function compressText(text, { keepHead = 1200, keepTail = 600 } = {}) {
  const value = String(text ?? '');
  if (value.length <= keepHead + keepTail) {
    return { text: value, originalChars: value.length, actualChars: value.length, compressed: false };
  }
  const head = value.slice(0, keepHead);
  const tail = value.slice(-keepTail);
  const omitted = value.length - head.length - tail.length;
  const marker = `\n… [evolve: ${omitted} chars omitted] …\n`;
  const output = `${head}${marker}${tail}`;
  return { text: output, originalChars: value.length, actualChars: output.length, compressed: true };
}

export function recordUsage(db, cfg, entry) {
  if (!cfg.ledger.enabled) return null;
  return db.run(
    `INSERT INTO token_ledger(at, session_id, turn, step, channel, provider, model,
                              input_tokens, output_tokens, cache_read, cache_write,
                              original_chars, actual_chars, saved_chars, tool_name, call_id, purpose, meta_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    entry.at ?? Date.now(),
    entry.sessionId ?? null,
    entry.turn ?? null,
    entry.step ?? null,
    String(entry.channel ?? 'main_request'),
    entry.provider ?? null,
    entry.model ?? null,
    entry.inputTokens ?? null,
    entry.outputTokens ?? null,
    entry.cacheRead ?? null,
    entry.cacheWrite ?? null,
    entry.originalChars ?? null,
    entry.actualChars ?? null,
    entry.savedChars ?? null,
    entry.toolName ?? null,
    entry.callId ?? null,
    entry.purpose ?? null,
    JSON.stringify(entry.meta ?? {}),
  );
}

export function recordToolOutput(db, cfg, { toolName, callId, sessionId, originalChars, actualChars, at = Date.now() }) {
  if (!cfg.ledger.enabled) return null;
  const saved = Math.max(0, Number(originalChars) - Number(actualChars));
  return recordUsage(db, cfg, {
    at,
    sessionId,
    channel: 'tool_output',
    toolName,
    callId,
    originalChars,
    actualChars,
    savedChars: saved,
    purpose: 'tool-output-compression',
  });
}

/** Aggregate savings for one session (used by `evolve_status`). */
export function ledgerSummary(db, { sessionId = null, since = null } = {}) {
  const filters = [];
  const args = [];
  if (sessionId) {
    filters.push('session_id = ?');
    args.push(sessionId);
  }
  if (since) {
    filters.push('at >= ?');
    args.push(since);
  }
  const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  const row = db.get(
    `SELECT COUNT(*) AS calls,
            COALESCE(SUM(input_tokens), 0)  AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(cache_read), 0)    AS cache_read,
            COALESCE(SUM(saved_chars), 0)   AS saved_chars,
            COALESCE(SUM(original_chars - actual_chars), 0) AS compressed_saved
       FROM token_ledger ${where}`,
    ...args,
  );
  return {
    calls: Number(row?.calls ?? 0),
    inputTokens: Number(row?.input_tokens ?? 0),
    outputTokens: Number(row?.output_tokens ?? 0),
    cacheReadTokens: Number(row?.cache_read ?? 0),
    savedChars: Number(row?.saved_chars ?? 0),
    compressedSaved: Number(row?.compressed_saved ?? 0),
  };
}

/** Retention cleanup; audit rows are never touched by this. */
export function pruneLedger(db, cfg, { now = Date.now() } = {}) {
  const days = Number(cfg.ledger.retentionDays) || 90;
  const cutoff = now - days * 86_400_000;
  const result = db.run('DELETE FROM token_ledger WHERE at < ?', cutoff);
  return Number(result.changes) || 0;
}
