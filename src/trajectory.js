/**
 * Session trajectory & statistics layer.
 *
 * Pairs DSH's native session events (`turn/start`, `user/message`, `tool/call`,
 * `tool/result`, `assistant/message`, `turn/end`, `feedback/message-put`) and
 * optional `dsh-session-stats` / `dsh-session-turn-outline` projections into
 * compact per-turn trace summaries (`turn_trace`), then mines:
 *   1. Verified error-recovery pairs (`failedTool -> recoveryTool`) into
 *      actionable `pitfall` memories.
 *   2. Repeated or positively-rated multi-step tool trajectories into
 *      evidence-backed skill drafts.
 *   3. Aggregate trajectory health metrics for status & UI.
 */
import { newId } from './ids.js';

const TARGET_KEYS = [
  'path',
  'Path',
  'TargetFile',
  'file',
  'filePath',
  'command',
  'CommandLine',
  'query',
  'pattern',
  'Query',
  'url',
  'name',
  'skill',
  'action',
];

const SECRET_KEY_RE = /(token|secret|password|apikey|api_key|credential|auth)/i;

/** Question-shaped prompts are one-off asks, not repeatable workflows. */
const QUESTION_LIKE_RE =
  /(?:[?？]$|(?:吗|呢|么)[。！!\s]*$|还是|更好|好不好|行不行|是不是|能不能|要不要|有没有|可不可以|值不值得|是否|哪个|哪款|哪种|哪些|什么|怎么|如何|为什么|为啥|\b(?:which|should\s+i|is\s+it\s+better|would\s+you\s+recommend|do\s+you\s+think)\b)/i;

/** Extract a safe, concise target label from raw tool arguments JSON. */
export function summarizeToolArgs(name, rawArgs) {
  if (!rawArgs) return '';
  let parsed = rawArgs;
  if (typeof rawArgs === 'string') {
    try {
      parsed = JSON.parse(rawArgs);
    } catch {
      return rawArgs.replace(/\s+/g, ' ').trim().slice(0, 60);
    }
  }
  if (!parsed || typeof parsed !== 'object') return '';
  for (const key of TARGET_KEYS) {
    if (SECRET_KEY_RE.test(key)) continue;
    const val = parsed[key];
    if (typeof val === 'string' && val.trim()) {
      return val.replace(/\s+/g, ' ').trim().slice(0, 80);
    }
  }
  return '';
}

/** Extract plain text from a DSH UserMessage or test event payload. */
export function extractUserPayload(data) {
  const msg = data?.message ?? data;
  const sourceKind = msg?.source?.kind ?? data?.source?.kind ?? null;
  const content = msg?.content ?? data?.content;
  let text = '';
  if (typeof content === 'string') {
    text = content.trim();
  } else if (Array.isArray(content)) {
    text = content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim();
  }
  const isHuman = sourceKind === null || sourceKind === 'user';
  return { isHuman, sourceKind, text };
}

/** Collapse consecutive identical tool names (ignoring evolve_* meta-tools). */
export function buildToolSignature(calls) {
  const seq = [];
  for (const call of calls) {
    const name = String(call?.name ?? '').trim();
    if (!name || name.startsWith('evolve_')) continue;
    if (seq[seq.length - 1] !== name) seq.push(name);
  }
  return seq.slice(0, 12).join('->');
}

/**
 * Identify verified error-recovery pairs inside a completed turn:
 * a failed non-evolve tool followed by a successful non-evolve tool.
 */
export function extractRecoveries(calls) {
  const recoveries = [];
  const seen = new Set();
  for (let i = 0; i < calls.length; i += 1) {
    const failed = calls[i];
    if (!failed || failed.ok !== false || String(failed.name ?? '').startsWith('evolve_')) continue;
    for (let j = i + 1; j < calls.length; j += 1) {
      const next = calls[j];
      if (!next || next.ok !== true || String(next.name ?? '').startsWith('evolve_')) continue;
      const reason = String(failed.errorCode || failed.errorReason || '').slice(0, 80);
      const key = `${failed.name}::${reason}->${next.name}`;
      if (!seen.has(key)) {
        seen.add(key);
        recoveries.push({
          failedTool: failed.name,
          failedTarget: failed.target || '',
          failedReason: reason,
          recoveryTool: next.name,
          recoveryTarget: next.target || '',
        });
      }
      break;
    }
  }
  return recoveries;
}

/** Per-session live trajectory accumulator backed by `turn_trace`. */
export function createTrajectoryTracker({ db, clock = () => Date.now() }) {
  const sessions = new Map();

  const getOrInit = (sessionId) => {
    let s = sessions.get(sessionId);
    if (!s) {
      s = {
        turn: 1,
        prompt: '',
        response: '',
        callsById: new Map(),
        orderedCalls: [],
        lastStats: { llmMs: 0, toolMs: 0, steps: 0 },
        pendingFeedback: null,
      };
      sessions.set(sessionId, s);
    }
    return s;
  };

  return {
    onTurnStart(sessionId, { turn } = {}) {
      if (!sessionId) return;
      const s = getOrInit(sessionId);
      s.turn = Number(turn) || s.turn;
      s.prompt = '';
      s.response = '';
      s.callsById.clear();
      s.orderedCalls = [];
      s.pendingFeedback = null;
    },

    onUserMessage(sessionId, data) {
      const parsed = extractUserPayload(data);
      if (!sessionId || !parsed.isHuman || !parsed.text) return parsed;
      const s = getOrInit(sessionId);
      if (!s.prompt) s.prompt = parsed.text.slice(0, 240);
      return parsed;
    },

    onToolCall(sessionId, { callId, name, arguments: rawArgs, turn, at } = {}) {
      if (!sessionId || !name) return;
      const s = getOrInit(sessionId);
      if (turn != null && Number(turn) !== s.turn) s.turn = Number(turn);
      const entry = {
        callId: callId ? String(callId) : `call_${s.orderedCalls.length + 1}`,
        name: String(name),
        target: summarizeToolArgs(name, rawArgs),
        startedAt: Number(at ?? clock()),
        ms: 0,
        ok: true,
        errorCode: null,
        errorReason: null,
      };
      s.orderedCalls.push(entry);
      if (callId) s.callsById.set(String(callId), entry);
    },

    onToolResult(sessionId, { callId, name, isError = false, error = null, at } = {}) {
      if (!sessionId) return;
      const s = getOrInit(sessionId);
      const now = Number(at ?? clock());
      let entry = callId ? s.callsById.get(String(callId)) : null;
      if (!entry && name) {
        for (let i = s.orderedCalls.length - 1; i >= 0; i -= 1) {
          if (s.orderedCalls[i].name === name) {
            entry = s.orderedCalls[i];
            break;
          }
        }
      }
      if (!entry && name) {
        entry = {
          callId: callId ? String(callId) : `res_${s.orderedCalls.length + 1}`,
          name: String(name),
          target: '',
          startedAt: now,
          ms: 0,
          ok: true,
          errorCode: null,
          errorReason: null,
        };
        s.orderedCalls.push(entry);
      }
      if (!entry) return;
      entry.ms = Math.max(0, now - Number(entry.startedAt || now));
      const failed = Boolean(isError || error);
      entry.ok = !failed;
      if (failed) {
        entry.errorCode = error?.code ?? error?.name ?? 'error';
        entry.errorReason = error?.reason ? String(error.reason).slice(0, 120) : null;
      }
    },

    onAssistantMessage(sessionId, text) {
      if (!sessionId || !text) return;
      const s = getOrInit(sessionId);
      s.response = String(text).replace(/\s+/g, ' ').trim().slice(0, 240);
    },

    onTurnEnd(sessionId, { projectId = null, turn, reason = 'completed', statsSnapshot = null, outlineSnapshot = null, now } = {}) {
      if (!sessionId) return null;
      const s = getOrInit(sessionId);
      const turnNo = Number(turn ?? s.turn) || 1;
      const at = Number(now ?? clock());
      const turnReason = typeof reason === 'string' ? reason : (reason?.kind ?? 'completed');

      let llmMs = 0;
      let toolMs = 0;
      let steps = 0;
      if (statsSnapshot && typeof statsSnapshot === 'object') {
        llmMs = Math.max(0, Number(statsSnapshot.llmMs ?? 0) - s.lastStats.llmMs);
        toolMs = Math.max(0, Number(statsSnapshot.toolMs ?? 0) - s.lastStats.toolMs);
        steps = Math.max(0, Number(statsSnapshot.steps ?? 0) - s.lastStats.steps);
        s.lastStats = {
          llmMs: Number(statsSnapshot.llmMs ?? 0),
          toolMs: Number(statsSnapshot.toolMs ?? 0),
          steps: Number(statsSnapshot.steps ?? 0),
        };
      } else {
        for (const call of s.orderedCalls) toolMs += Number(call.ms ?? 0);
      }

      const outlineEntry = Array.isArray(outlineSnapshot?.turns)
        ? outlineSnapshot.turns.find((t) => Number(t.turn) === turnNo)
        : null;
      const promptPreview = s.prompt || String(outlineEntry?.prompt ?? '').slice(0, 240);
      const responsePreview = s.response || String(outlineEntry?.response ?? '').slice(0, 240);

      const nonEvolve = s.orderedCalls.filter((c) => !String(c.name).startsWith('evolve_'));
      const toolSeq = nonEvolve.slice(0, 40).map((c) => ({
        name: c.name,
        target: c.target || undefined,
        ok: c.ok,
        ms: c.ms || undefined,
        errorCode: c.errorCode || undefined,
      }));
      const toolSig = buildToolSignature(nonEvolve);
      const toolsTotal = nonEvolve.length;
      const toolsFailed = nonEvolve.filter((c) => !c.ok).length;
      const recoveries = turnReason === 'completed' ? extractRecoveries(s.orderedCalls) : [];

      const id = newId('trc', at);
      db.run(
        `INSERT INTO turn_trace(
           id, session_id, project_id, turn, prompt_preview, response_preview,
           tool_seq_json, tool_sig, tools_total, tools_failed, recovery_json,
           turn_reason, llm_ms, tool_ms, steps, feedback_rating, feedback_note, created_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(session_id, turn) DO UPDATE SET
           project_id = COALESCE(excluded.project_id, turn_trace.project_id),
           prompt_preview = CASE WHEN excluded.prompt_preview <> '' THEN excluded.prompt_preview ELSE turn_trace.prompt_preview END,
           response_preview = CASE WHEN excluded.response_preview <> '' THEN excluded.response_preview ELSE turn_trace.response_preview END,
           tool_seq_json = excluded.tool_seq_json,
           tool_sig = excluded.tool_sig,
           tools_total = excluded.tools_total,
           tools_failed = excluded.tools_failed,
           recovery_json = excluded.recovery_json,
           turn_reason = excluded.turn_reason,
           llm_ms = excluded.llm_ms,
           tool_ms = excluded.tool_ms,
           steps = excluded.steps`,
        id,
        sessionId,
        projectId,
        turnNo,
        promptPreview,
        responsePreview,
        JSON.stringify(toolSeq),
        toolSig || null,
        toolsTotal,
        toolsFailed,
        JSON.stringify(recoveries),
        turnReason,
        llmMs,
        toolMs,
        steps,
        s.pendingFeedback?.rating ?? null,
        s.pendingFeedback?.note ?? null,
        at,
      );

      const saved = db.get('SELECT * FROM turn_trace WHERE session_id = ? AND turn = ?', sessionId, turnNo);
      // Prepare for the next turn while preserving cumulative `lastStats`.
      s.turn = turnNo + 1;
      s.prompt = '';
      s.response = '';
      s.callsById.clear();
      s.orderedCalls = [];
      s.pendingFeedback = null;
      return saved;
    },

    onFeedback(sessionId, { rating, note = null, category = null } = {}) {
      if (!sessionId || !['positive', 'negative'].includes(rating)) return null;
      const combinedNote = [category, note].filter(Boolean).join(': ').slice(0, 240) || null;
      const latest = db.get(
        'SELECT * FROM turn_trace WHERE session_id = ? ORDER BY turn DESC LIMIT 1',
        sessionId,
      );
      if (latest) {
        db.run(
          'UPDATE turn_trace SET feedback_rating = ?, feedback_note = ? WHERE id = ?',
          rating,
          combinedNote,
          latest.id,
        );
        return db.get('SELECT * FROM turn_trace WHERE id = ?', latest.id);
      }
      const s = getOrInit(sessionId);
      s.pendingFeedback = { rating, note: combinedNote };
      return null;
    },

    clearSession(sessionId) {
      sessions.delete(sessionId);
    },
  };
}

/**
 * Mine verified error -> recovery trajectories into pitfall memory candidates.
 */
export function mineRecoveryPitfalls(db, { projectId, minCount = 2, limit = 6 } = {}) {
  if (!projectId) return [];
  const rows = db.all(
    `SELECT id, prompt_preview, recovery_json, feedback_rating
       FROM turn_trace
      WHERE project_id = ?
        AND turn_reason = 'completed'
        AND tools_failed > 0
        AND distilled_at IS NULL
        AND recovery_json <> '[]'
      ORDER BY created_at DESC
      LIMIT 60`,
    projectId,
  );
  const buckets = new Map();
  for (const row of rows) {
    let recoveries = [];
    try {
      recoveries = JSON.parse(row.recovery_json);
    } catch {
      recoveries = [];
    }
    for (const rec of recoveries) {
      if (!rec?.failedTool || !rec?.recoveryTool) continue;
      const key = `${rec.failedTool}::${rec.failedReason || 'error'}->${rec.recoveryTool}`;
      const bucket = buckets.get(key) ?? {
        key,
        failedTool: rec.failedTool,
        failedReason: rec.failedReason || '',
        recoveryTool: rec.recoveryTool,
        recoveryTarget: rec.recoveryTarget || '',
        failedTarget: rec.failedTarget || '',
        count: 0,
        positiveCount: 0,
        traceIds: [],
      };
      bucket.count += 1;
      if (row.feedback_rating === 'positive') bucket.positiveCount += 1;
      if (!bucket.recoveryTarget && rec.recoveryTarget) bucket.recoveryTarget = rec.recoveryTarget;
      bucket.traceIds.push(row.id);
      buckets.set(key, bucket);
    }
  }
  const qualified = [];
  for (const b of buckets.values()) {
    if (b.count < minCount && b.positiveCount === 0) continue;
    const reasonTag = b.failedReason ? `（${b.failedReason}）` : '';
    const recoveryHint = b.recoveryTarget ? `${b.recoveryTool} (${b.recoveryTarget})` : b.recoveryTool;
    qualified.push({
      ...b,
      title: `避坑恢复：${b.failedTool}${reasonTag} → ${b.recoveryTool}`.slice(0, 120),
      body: `会话轨迹统计（${b.count} 次）：当 ${b.failedTool}${reasonTag} 失败后，可通过 ${recoveryHint} 恢复并完成任务。`,
    });
  }
  return qualified
    .sort((a, b) => (b.count + b.positiveCount * 2) - (a.count + a.positiveCount * 2))
    .slice(0, limit);
}

/**
 * Mine repeated or positively-rated multi-step tool trajectories into skill candidates.
 */
export function mineTrajectoryPatterns(db, { projectId, minRepeat = 2, limit = 6 } = {}) {
  const scope = projectId ? 'project_id = ?' : '1=1';
  const args = projectId ? [projectId] : [];
  const rows = db.all(
    `SELECT id, prompt_preview, tool_seq_json, tool_sig, tools_total, llm_ms, tool_ms, feedback_rating, feedback_note, created_at
       FROM turn_trace
      WHERE ${scope}
        AND turn_reason = 'completed'
        AND tools_total >= 2
        AND tool_sig IS NOT NULL
        AND distilled_at IS NULL
        AND COALESCE(feedback_rating, '') <> 'negative'
      ORDER BY created_at DESC
      LIMIT 120`,
    ...args,
  );
  const groups = new Map();
  for (const row of rows) {
    const sig = String(row.tool_sig);
    if (!sig.includes('->')) continue;
    const group = groups.get(sig) ?? {
      toolSig: sig,
      count: 0,
      positiveCount: 0,
      totalTools: 0,
      totalDurationMs: 0,
      traces: [],
      feedbackNotes: [],
    };
    group.count += 1;
    if (row.feedback_rating === 'positive') group.positiveCount += 1;
    if (row.feedback_note) group.feedbackNotes.push(row.feedback_note);
    group.totalTools += Number(row.tools_total || 0);
    group.totalDurationMs += Number(row.tool_ms || 0) + Number(row.llm_ms || 0);
    group.traces.push(row);
    groups.set(sig, group);
  }

  const candidates = [];
  for (const g of groups.values()) {
    const avgTools = g.totalTools / g.count;
    const avgDurationMs = g.totalDurationMs / g.count;
    // Repetition is the evidence: a workflow seen once, however positively
    // rated, is a one-off trace, not a reusable skill. Positive feedback only
    // boosts the score, never substitutes for a second occurrence.
    const qualifies = g.count >= minRepeat;
    if (!qualifies) continue;

    // Pick the best representative trace (prefer positive feedback + prompt present).
    const rep = [...g.traces].sort((a, b) => {
      const aPos = a.feedback_rating === 'positive' ? 1 : 0;
      const bPos = b.feedback_rating === 'positive' ? 1 : 0;
      if (bPos !== aPos) return bPos - aPos;
      return (b.prompt_preview?.length ?? 0) - (a.prompt_preview?.length ?? 0);
    })[0];

    // A trace dump of bare tool names is not a procedure. Require concrete
    // steps (name: target) before the pattern earns a skill draft, and drop
    // question-shaped prompts: those are one-off asks, not workflows.
    let steps = [];
    try {
      const seq = JSON.parse(rep.tool_seq_json);
      steps = seq
        .filter((item) => item && item.ok !== false)
        .slice(0, 8)
        .map((item) => (item.target ? `${item.name}: ${item.target}` : item.name));
    } catch {
      steps = g.toolSig.split('->');
    }
    const withTarget = steps.filter((step) => step.includes(': ')).length;
    if (withTarget < 2) continue;
    if (QUESTION_LIKE_RE.test(String(rep.prompt_preview ?? ''))) continue;
    const score = g.count * 1.5 + g.positiveCount * 2 + Math.min(2, avgTools / 4) + Math.min(1, avgDurationMs / 15000);
    candidates.push({
      toolSig: g.toolSig,
      count: g.count,
      positiveCount: g.positiveCount,
      avgTools: Number(avgTools.toFixed(1)),
      avgDurationMs: Math.round(avgDurationMs),
      samplePrompt: rep.prompt_preview || g.toolSig,
      steps,
      feedbackNotes: g.feedbackNotes.slice(0, 3),
      traceIds: g.traces.map((t) => t.id),
      score: Number(score.toFixed(2)),
    });
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Mark traces as distilled so they are not re-proposed on subsequent cycles. */
export function markTracesDistilled(db, traceIds, now = Date.now()) {
  if (!Array.isArray(traceIds) || traceIds.length === 0) return 0;
  let updated = 0;
  db.tx((h) => {
    for (const id of traceIds) {
      const res = h.run('UPDATE turn_trace SET distilled_at = COALESCE(distilled_at, ?) WHERE id = ?', now, id);
      updated += Number(res.changes ?? 0);
    }
  });
  return updated;
}

/** Aggregate trajectory statistics for status and settings overview. */
export function trajectoryStats(db, { projectId = null } = {}) {
  const where = projectId ? 'WHERE project_id = ?' : '';
  const args = projectId ? [projectId] : [];
  const row = db.get(
    `SELECT
       COUNT(*) AS total_turns,
       SUM(CASE WHEN turn_reason = 'completed' THEN 1 ELSE 0 END) AS completed_turns,
       SUM(CASE WHEN tools_failed > 0 THEN 1 ELSE 0 END) AS turns_with_errors,
       COALESCE(AVG(tools_total), 0) AS avg_tools,
       COALESCE(AVG(tool_ms), 0) AS avg_tool_ms,
       COALESCE(AVG(llm_ms), 0) AS avg_llm_ms,
       SUM(CASE WHEN feedback_rating = 'positive' THEN 1 ELSE 0 END) AS positive_feedback,
       SUM(CASE WHEN feedback_rating = 'negative' THEN 1 ELSE 0 END) AS negative_feedback
     FROM turn_trace ${where}`,
    ...args,
  );
  const topWorkflows = db.all(
    `SELECT tool_sig, COUNT(*) AS count, SUM(CASE WHEN feedback_rating = 'positive' THEN 1 ELSE 0 END) AS positive
       FROM turn_trace
      ${where ? `${where} AND` : 'WHERE'} tool_sig IS NOT NULL AND turn_reason = 'completed'
      GROUP BY tool_sig
      ORDER BY count DESC, positive DESC
      LIMIT 5`,
    ...args,
  );
  const total = Number(row?.total_turns ?? 0);
  const completed = Number(row?.completed_turns ?? 0);
  return {
    totalTurns: total,
    completedTurns: completed,
    completionRate: total > 0 ? Number((completed / total).toFixed(2)) : 1,
    turnsWithErrors: Number(row?.turns_with_errors ?? 0),
    avgTools: Number(Number(row?.avg_tools ?? 0).toFixed(1)),
    avgToolMs: Math.round(Number(row?.avg_tool_ms ?? 0)),
    avgLlmMs: Math.round(Number(row?.avg_llm_ms ?? 0)),
    positiveFeedback: Number(row?.positive_feedback ?? 0),
    negativeFeedback: Number(row?.negative_feedback ?? 0),
    topWorkflows: topWorkflows.map((w) => ({
      toolSig: w.tool_sig,
      count: Number(w.count),
      positive: Number(w.positive ?? 0),
    })),
  };
}

/** Replay historical events (e.g. from DSH `sessionQuery.listEvents`) into `turn_trace`. */
export function replaySessionEvents(tracker, { sessionId, projectId, events = [], statsSnapshot = null, outlineSnapshot = null } = {}) {
  if (!sessionId || !Array.isArray(events) || events.length === 0) return 0;
  let saved = 0;
  for (const event of events) {
    if (!event?.type) continue;
    const d = event.data ?? {};
    if (event.type === 'turn/start') {
      tracker.onTurnStart(sessionId, { turn: d.turn });
    } else if (event.type === 'user/message') {
      tracker.onUserMessage(sessionId, d);
    } else if (event.type === 'tool/call') {
      tracker.onToolCall(sessionId, { callId: d.callId, name: d.name, arguments: d.arguments, turn: d.turn, at: event.ts });
    } else if (event.type === 'tool/result') {
      tracker.onToolResult(sessionId, {
        callId: d.message?.callId ?? d.callId,
        name: d.message?.toolName ?? d.name,
        isError: Boolean(d.message?.isError || d.error),
        error: d.error,
        at: event.ts,
      });
    } else if (event.type === 'assistant/message') {
      const content = d.message?.content;
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
          : '';
      if (text) tracker.onAssistantMessage(sessionId, text);
    } else if (event.type === 'turn/end') {
      tracker.onTurnEnd(sessionId, {
        projectId,
        turn: d.turn,
        reason: d.reason,
        statsSnapshot,
        outlineSnapshot,
        now: event.ts,
      });
      saved += 1;
    } else if (event.type === 'feedback/message-put' && d.item?.rating) {
      tracker.onFeedback(sessionId, {
        rating: d.item.rating,
        note: d.item.note,
        category: d.item.category,
      });
    }
  }
  return saved;
}
