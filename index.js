/**
 * dsh-evolve-ultimate — Host plugin entry.
 *
 * Wiring only: storage, recall, memory, skills, proposal gate, ledger and the
 * model-facing tools are separate modules so each can be unit tested without a
 * running Harness.
 */
import os from 'node:os';
import { join } from 'node:path';
import { normalizeConfig, resolveDataDir } from './src/config.js';
import { dbPathFor, openDatabase } from './src/db.js';
import { createTokenizer, fingerprint } from './src/text.js';
import { ensureProject } from './src/memory.js';
import { buildInjection, SECTION_NAME, SECTION_ORDER } from './src/inject.js';
import { recordToolOutput, recordUsage } from './src/ledger.js';
import { bumpSignal } from './src/signals.js';
import { toCandidate, toDefinition, listSkills, recordSkillCall } from './src/skills.js';
import { buildTools } from './src/tools.js';
import { createRateLimiter } from './src/ratelimit.js';
import { draftSkillWithAux, readCandidates, summarizePitfallWithAux } from './src/rerank.js';
import { createOpenAIStream, resolveAuxApiKey } from './src/aux-openai.js';
import { compressText } from './src/ledger.js';
import { enqueue, runSchedulerCycle, schedulerStatus, setPaused, isPaused } from './src/scheduler.js';
import { createHandlers, extractUserPreference, noteTurn, reflectSession, reflectSessionWithAux } from './src/reflect.js';
import { createTrajectoryTracker, replaySessionEvents, trajectoryStats } from './src/trajectory.js';
import { createEvolveCommand } from './src/command.js';
import { audit, createProposal } from './src/proposal.js';
import { installPanelRoutes } from './src/panel.js';
import { pluginVersion } from './src/version.js';

/** Tool results that must reach the model byte-for-byte. */
const NO_COMPRESS = new Set([
  'read',
  'read_image',
  'apply_patch',
  'edit',
  'write',
  'present',
  'todo_write',
  'ask_user_question',
]);

const LOG_PREFIX = '[evolve]';

/**
 * Services this plugin registers on.
 *
 * `inject` makes them available as **context properties** (`ctx.tools`), which
 * is how shipped plugins use them; `ctx.get('tools')` does NOT resolve them
 * from an isolated bundle context. Resolve every service with `service(name)`,
 * which tries the property first and falls back to `ctx.get` for plain test
 * contexts. `llm` and `approval` stay optional and are resolved per call.
 */
export const inject = ['tools', 'skills', 'systemPrompt', 'commands', 'approval', 'llm'];

const service = (ctx, name) => {
  // Property access on a service that is NOT in `inject` throws in this build
  // ("cannot get property \"approval\" without inject"), so it must be guarded;
  // `ctx.get` is the quiet lookup that returns undefined instead.
  return safeProperty(ctx, name) ?? safeGet(ctx, name);
};

function safeProperty(ctx, name) {
  try {
    return ctx?.[name] ?? undefined;
  } catch {
    return undefined;
  }
}

function safeGet(ctx, name) {
  try {
    return ctx?.get?.(name) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Extract plain text from a Harness message (content blocks or string). */
export function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

export const normalizeApprovalOutcome = (value) => {
  if (value === true) return 'allowed-once';
  if (value === false) return 'rejected';
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (['allowed-once', 'allowed_once', 'allowed', 'approved', 'approve', 'allow'].includes(s)) return 'allowed-once';
    if (['rejected', 'denied', 'reject', 'deny'].includes(s)) return 'rejected';
    if (['cancelled', 'canceled', 'cancel'].includes(s)) return 'cancelled';
    return 'unavailable';
  }
  if (value && typeof value === 'object') {
    for (const key of ['outcome', 'decision', 'result', 'status']) {
      if (typeof value[key] === 'string') {
        const r = normalizeApprovalOutcome(value[key]);
        if (r !== 'unavailable') return r;
      }
    }
    if (value.approved === true || value.allowed === true) return 'allowed-once';
    if (value.approved === false || value.allowed === false) return 'rejected';
    if (value.cancelled === true || value.canceled === true) return 'cancelled';
  }
  return 'unavailable';
};
export const resolveApprovalTimeoutMs = (cfg) => {
  const n = Number(cfg?.approval?.timeoutMs);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.max(Math.trunc(n), 1000), 60000) : 15000;
};

/**
 * Build the engine that every surface shares. Deliberately free of Cordis
 * types: `apply()` below supplies the two Harness-facing callbacks.
 */
export function createEngine(rawConfig = {}, options = {}) {
  const cfg = normalizeConfig(rawConfig);
  const env = options.env ?? process.env;
  const dataDir = resolveDataDir(cfg.dataDir, env, options.home ?? os.homedir());
  const db = openDatabase(options.dbFile ?? dbPathFor(dataDir));
  const tokenizer = createTokenizer({ mode: cfg.recall.tokenizer, loadJieba: options.loadJieba });
  const clock = options.clock ?? (() => Date.now());
  const resolveCwd = options.resolveCwd ?? (() => process.cwd());

  const state = {
    writeStamp: 0,
    projects: new Map(),
    queries: new Map(),
    cache: new Map(),
    injected: new Map(),
    sessionSkills: new Map(),
    lastTurnSkills: new Map(),
  };

  const bumpWrite = () => {
    state.writeStamp += 1;
    state.cache.clear();
  };

  const projectIdForRoot = (root) => {
    const row = db.get(
      `SELECT id FROM project
        WHERE root = ? OR ? LIKE root || '%'
        ORDER BY length(root) DESC LIMIT 1`,
      root,
      root,
    );
    return row?.id ?? null;
  };

  const resolveProject = (exec) => {
    const sessionId = exec?.agent?.id ?? exec?.sessionId ?? null;
    if (sessionId && state.projects.has(sessionId)) {
      const cached = state.projects.get(sessionId);
      return { projectId: cached.projectId, root: cached.root };
    }
    let root = '';
    try {
      root = String(resolveCwd(exec) ?? '').trim();
    } catch {
      root = '';
    }
    if (!root) root = process.cwd();
    const project = ensureProject(db, root, { now: clock() });
    if (sessionId) state.projects.set(sessionId, { projectId: project.id, root: project.root });
    return { projectId: project.id, root: project.root };
  };

  // Aux transport (v2.1.0 modes): agnes/custom go direct over an
  // OpenAI-compatible endpoint when an address + key are configured; host
  // mode always uses the Harness-provided stream. An agnes/custom setup
  // without a key yet falls back to the host stream (the host resolves the
  // provider/model it was given), so aux degrades instead of going dark;
  // with no host stream either, aux stays unavailable and callers degrade
  // to deterministic RRF.
  let auxStream = options.stream ?? null;
  let auxProviderLabel = cfg.auxModel.mode === 'host' ? 'host' : cfg.auxModel.provider;
  const directReady =
    (cfg.auxModel.mode === 'agnes' || cfg.auxModel.mode === 'custom') &&
    cfg.auxModel.apiBase &&
    resolveAuxApiKey(cfg, env);
  if (directReady) {
    auxStream = createOpenAIStream({ cfg, env, fetchFn: options.fetchFn });
    auxProviderLabel = cfg.auxModel.mode === 'agnes' ? 'agnes' : 'openai-compatible';
  }

  const limiter = createRateLimiter({ rpm: cfg.auxModel.rpm, burst: cfg.auxModel.burst }, clock);
  const syncDir = cfg.sync.path || (cfg.sync.backend !== 'none' ? join(dataDir, 'sync') : '');

  const recordAuxUsage = (purpose, result) => {
    if (result?.usage) {
      recordUsage(db, cfg, {
        at: clock(),
        channel: 'aux_call',
        provider: auxProviderLabel,
        model: cfg.auxModel.mode === 'host' ? 'host' : cfg.auxModel.model,
        inputTokens: result.usage.inputTokens ?? null,
        outputTokens: result.usage.outputTokens ?? null,
        cacheRead: result.usage.cacheReadTokens ?? null,
        purpose,
        meta: { degraded: result.degraded, usedFallback: !result.ok },
      });
    }
    if (result && !result.ok) {
      recordUsage(db, cfg, {
        at: clock(),
        channel: 'aux_call',
        provider: auxProviderLabel,
        model: cfg.auxModel.mode === 'host' ? 'host' : cfg.auxModel.model,
        purpose: `${purpose}-degraded`,
        meta: { degraded: result.degraded, attempts: result.attempts },
      });
    }
  };

  const auxRuntime = {
    available: Boolean(cfg.auxModel.enabled && auxStream),
    async read({ candidates, query }) {
      if (!auxStream) return { ok: false, mode: 'rrf', degraded: 'no-stream', order: [] };
      const result = await readCandidates({
        candidates,
        query,
        cfg,
        stream: auxStream,
        limiter,
      });
      recordAuxUsage('recall-rank', result);
      return result;
    },
    async draftSkill({ sample, count, steps, toolSig, feedbackNotes }) {
      if (!auxStream) return { ok: false, mode: 'deterministic', degraded: 'no-stream', draft: null };
      const result = await draftSkillWithAux({
        sample,
        count,
        steps,
        toolSig,
        feedbackNotes,
        cfg,
        stream: auxStream,
        limiter,
      });
      recordAuxUsage('reflect-skill', result);
      return result;
    },
    async summarizePitfall({ sample, count }) {
      if (!auxStream) return { ok: false, mode: 'deterministic', degraded: 'no-stream', pitfall: null };
      const result = await summarizePitfallWithAux({
        sample,
        count,
        cfg,
        stream: auxStream,
        limiter,
      });
      recordAuxUsage('reflect-pitfall', result);
      return result;
    },
  };

  const trajectory = createTrajectoryTracker({ db, clock });

  const backfillSession = async (sessionId, projectId) => {
    const querySvc = options.getSessionQuery?.() ?? options.sessionQuery ?? null;
    if (!querySvc?.listEvents || !sessionId) return 0;
    const existing = db.get('SELECT COUNT(*) AS n FROM turn_trace WHERE session_id = ?', sessionId);
    if (Number(existing?.n ?? 0) > 0) return 0;
    const events = await querySvc.listEvents(sessionId);
    if (!Array.isArray(events) || events.length === 0) return 0;
    return replaySessionEvents(trajectory, { sessionId, projectId, events });
  };

  const handlers = createHandlers({ db, cfg, tokenizer, clock, aux: auxRuntime, backfillSession, env, home: options.home ?? os.homedir(), dataDir });

  const schedulerApi = {
    status: (opts = {}) => schedulerStatus(db, cfg, { now: opts.now ?? clock() }),
    run: (opts = {}) =>
      runSchedulerCycle(
        { db, cfg, tokenizer },
        {
          now: opts.now ?? clock(),
          forced: opts.forced ?? true,
          isIdle: opts.isIdle ?? true,
          pressure: opts.pressure,
          handlers,
          reason: opts.reason,
        },
      ),
    pause: () => setPaused(db, true, clock()),
    resume: () => setPaused(db, false, clock()),
    paused: () => isPaused(db),
    limiter,
  };

  const reflectNow = (sessionId, opts = {}) => {
    const outcome = reflectSession({ db, cfg, tokenizer, now: clock() }, {
      sessionId,
      turns: opts.turns,
      invalidate: options.invalidateSkills,
    });
    if (!outcome.skipped) bumpWrite();
    return outcome;
  };

  const reflectNowAsync = async (sessionId, opts = {}) => {
    const outcome = auxRuntime.available
      ? await reflectSessionWithAux({ db, cfg, tokenizer, aux: auxRuntime, now: clock() }, {
          sessionId,
          turns: opts.turns,
          invalidate: options.invalidateSkills,
        })
      : reflectSession({ db, cfg, tokenizer, now: clock() }, {
          sessionId,
          turns: opts.turns,
          invalidate: options.invalidateSkills,
        });
    if (!outcome.skipped) bumpWrite();
    return outcome;
  };

  const noteSkillUsed = (sessionId, skillName) => {
    if (!sessionId || !skillName) return;
    const entry = state.sessionSkills.get(sessionId) ?? { skills: new Set(), hadError: false };
    entry.skills.add(skillName);
    state.sessionSkills.set(sessionId, entry);
  };

  const flushSessionSkills = (sessionId) => {
    const entry = state.sessionSkills.get(sessionId);
    if (!entry || entry.skills.size === 0) return;
    state.sessionSkills.delete(sessionId);
    const outcome = entry.hadError ? 'failure' : 'success';
    const now = clock();
    const used = [...entry.skills];
    state.lastTurnSkills.set(sessionId, used);
    for (const skillName of used) {
      recordSkillCall(db, skillName, outcome, { sessionId, now });
    }
  };

  const toolset = buildTools({
    db,
    cfg,
    tokenizer,
    resolveProject,
    clock,
    dataDir,
    syncDir,
    aux: auxRuntime,
    approval: options.approval ?? null,
    scheduler: schedulerApi,
    noteSkillUsed,
    invalidateSkills: () => {
      bumpWrite();
      try {
        options.invalidateSkills?.();
      } catch {
        /* best effort */
      }
    },
  });

  /** Prompt text for one session, cached until content or query changes. */
  const injectionText = (sessionId) => {
    const project = state.projects.get(sessionId);
    const projectId = project?.projectId ?? projectIdForRoot(String(resolveCwd({ agent: { id: sessionId } }) ?? ''));
    if (!projectId) return '';
    const query = state.queries.get(sessionId) ?? '';
    const key = `${sessionId}:${state.writeStamp}:${query.length}:${fingerprint(query).slice(0, 8)}`;
    const hit = state.cache.get(sessionId);
    if (hit && hit.key === key) return hit.text;
    const injection = buildInjection(db, tokenizer, cfg, { projectId, query, now: clock() });
    state.cache.set(sessionId, { key, text: injection.text });
    state.injected.set(sessionId, injection.items.map((item) => item.id));
    return injection.text;
  };

  const sessionState = {
    get: (sessionId) => ({ text: injectionText(sessionId) }),
  };

  function noteUserMessage(sessionId, text) {
    const value = String(text ?? '').trim();
    if (!value || value.startsWith('/')) return;
    state.queries.set(sessionId, value.slice(0, 2000));
    const project = state.projects.get(sessionId);
    if (project && value.length >= 8) {
      const now = clock();
      bumpSignal(db, cfg, {
        projectId: project.projectId,
        sessionId,
        kind: 'demand',
        key: fingerprint(value),
        sample: value,
        tokenizer,
        at: now,
      });
      const pref = extractUserPreference(value);
      if (pref) {
        if (pref.strong && cfg.approval.lowRiskAuto && cfg.approval.mode !== 'all') {
          try {
            const created = createProposal(
              db,
              cfg,
              {
                kind: 'memory_write',
                projectId: project.projectId,
                origin: 'auto_preference',
                sessionId,
                confidence: pref.confidence,
                evidence: [{ quote: pref.body }],
                payload: {
                  kind: 'preference',
                  title: pref.title,
                  body: pref.body,
                  tags: pref.tags,
                },
                now,
              },
              { tokenizer, invalidate: () => bumpWrite() },
            );
            if (created.ok) bumpWrite();
          } catch {
            /* duplicate or near-duplicate preference already stored */
          }
        } else {
          bumpSignal(db, cfg, {
            projectId: project.projectId,
            sessionId,
            kind: 'preference',
            key: `pref::${fingerprint(pref.body).slice(0, 16)}`,
            sample: pref.body,
            tokenizer,
            at: now,
          });
        }
      }
    }
  }

  function noteToolResult(sessionId, { name, error }) {
    if (!error) return;
    const activeSkills = state.sessionSkills.get(sessionId);
    if (activeSkills) activeSkills.hadError = true;
    const project = state.projects.get(sessionId);
    bumpSignal(db, cfg, {
      projectId: project?.projectId ?? null,
      sessionId,
      kind: 'error',
      key: `${name}::${error.code ?? error.name ?? 'unknown'}`,
      sample: `${name}: ${error.reason ?? error.code ?? ''}`.slice(0, 240),
      at: clock(),
    });
  }

  function noteFeedback(sessionId, item) {
    if (!sessionId || !item?.rating) return null;
    const rating = item.rating;
    if (!['positive', 'negative'].includes(rating)) return null;
    const trace = trajectory.onFeedback(sessionId, {
      rating,
      note: item.note ?? null,
      category: item.category ?? null,
    });
    const now = clock();
    const injectedIds = state.injected.get(sessionId) ?? [];
    if (injectedIds.length > 0) {
      db.tx((h) => {
        for (const memId of injectedIds) {
          if (rating === 'positive') {
            h.run(
              "UPDATE memory SET heat = MIN(1.0, heat + 0.15), confidence = MIN(1.0, confidence + 0.05), updated_at = ? WHERE id = ? AND status IN ('active','stale')",
              now,
              memId,
            );
          } else {
            h.run(
              "UPDATE memory SET heat = MAX(0.05, heat - 0.08), updated_at = ? WHERE id = ? AND pinned = 0 AND status IN ('active','stale')",
              now,
              memId,
            );
          }
        }
      });
    }
    const recentSkills = state.lastTurnSkills.get(sessionId) ?? [];
    for (const skillName of recentSkills) {
      recordSkillCall(db, skillName, rating === 'positive' ? 'success' : 'failure', {
        sessionId,
        note: `feedback:${rating}${item.note ? `:${String(item.note).slice(0, 60)}` : ''}`,
        now,
      });
    }
    if (rating === 'negative' && item.note && String(item.note).trim().length >= 6) {
      const project = state.projects.get(sessionId);
      bumpSignal(db, cfg, {
        projectId: project?.projectId ?? null,
        sessionId,
        kind: 'error',
        key: `feedback::${fingerprint(String(item.note)).slice(0, 12)}`,
        sample: `用户负反馈(${item.category ?? 'general'}): ${String(item.note).slice(0, 200)}`,
        at: now,
      });
    }
    bumpWrite();
    return trace;
  }

  function noteUsage(sessionId, message, event) {
    if (!cfg.ledger.enabled) return;
    const usage = event?.usage;
    const provider = message?.source?.provider;
    const model = message?.source?.model;
    if (!usage && !provider) return;
    recordUsage(db, cfg, {
      at: clock(),
      sessionId,
      turn: event?.turn ?? null,
      step: event?.step ?? null,
      channel: 'main_request',
      provider: provider ?? null,
      model: model ?? null,
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      cacheRead: usage?.cacheReadTokens ?? null,
      cacheWrite: usage?.cacheWriteTokens ?? null,
      purpose: 'assistant-message',
    });
  }

  const skillProvider = {
    name: cfg.skills.providerName,
    async list(options2 = {}) {
      const cwd = String(options2.cwd ?? '');
      const projectId = cwd ? projectIdForRoot(cwd) : null;
      const rows = listSkills(db, projectId, { status: ['active', 'stale'] });
      return rows.map((row, index) => toCandidate({ ...row, provider: cfg.skills.providerName }, index));
    },
    async get(candidate) {
      const row = db.get('SELECT * FROM skill WHERE name = ?', candidate?.name);
      if (!row) return undefined;
      if (row.status === 'tombstone') return undefined;
      const sessionId = candidate?.sessionId ?? candidate?.agentId ?? null;
      if (sessionId) noteSkillUsed(sessionId, row.name);
      else recordSkillCall(db, row.name, 'success', { note: 'catalog:get', now: clock() });
      return toDefinition(db, row, cfg.skills.providerName);
    },
  };

  function status() {
    const row = db.get(
      `SELECT (SELECT COUNT(*) FROM memory) AS memories,
              (SELECT COUNT(*) FROM skill) AS skills,
              (SELECT COUNT(*) FROM skill_version) AS skill_versions,
              (SELECT COUNT(*) FROM proposal WHERE status = 'pending') AS pending,
              (SELECT COUNT(*) FROM audit) AS audit_rows,
              (SELECT COUNT(*) FROM token_ledger) AS ledger_rows`,
    );
    return {
      dataDir,
      schemaVersion: db.get('SELECT v FROM schema_meta WHERE k = ?', 'schema_version')?.v ?? null,
      tokenizer: { kind: tokenizer.kind, reason: tokenizer.reason },
      counts: row,
      writeStamp: state.writeStamp,
      sessions: state.projects.size,
      trajectory: trajectoryStats(db),
      config: {
        recall: cfg.recall.enabled,
        injectChars: cfg.inject.budgetChars,
        approvalMode: cfg.approval.mode,
        auxModel: cfg.auxModel.enabled ? (cfg.auxModel.mode === 'host' ? 'host' : `${auxProviderLabel}/${cfg.auxModel.model}`) : 'off',
        compressToolOutputs: cfg.ledger.compressToolOutputs,
        sync: cfg.sync.enabled ? cfg.sync.backend : 'off',
      },
    };
  }

  return {
    cfg,
    db,
    tokenizer,
    dataDir,
    syncDir,
    clock,
    toolset,
    skillProvider,
    state,
    bumpWrite,
    resolveProject,
    projectIdForRoot,
    injectionText,
    noteUserMessage,
    noteToolResult,
    noteUsage,
    noteFeedback,
    trajectory,
    status,
    scheduler: schedulerApi,
    aux: auxRuntime,
    handlers,
    reflectNow,
    reflectNowAsync,
    noteSkillUsed,
    flushSessionSkills,
    // Shared invalidation for surfaces outside the tool closures (the settings
    // page applies proposals directly and must refresh the same caches).
    invalidate() {
      bumpWrite();
      try {
        options.invalidateSkills?.();
      } catch {
        /* best effort */
      }
    },
    enqueueReflect(sessionId, turns) {
      const projectId = state.projects.get(sessionId)?.projectId ?? null;
      return enqueue(
        db,
        {
          kind: 'reflect_session',
          target: sessionId,
          projectId,
          payload: { turns, reflectedTurns: null },
          priority: 10,
          dedupeKey: `reflect:${sessionId}:${turns}`,
          notBefore: clock(),
        },
        clock(),
      );
    },
    noteTurn: (sessionId, projectId, turns = 1) => {
      flushSessionSkills(sessionId);
      return noteTurn(db, { sessionId, projectId, turns, now: clock() });
    },
    sessionState,
    async init() {
      await tokenizer.init();
      return status();
    },
    close() {
      db.close();
    },
  };
}

/**
 * Cordis entry. Every registration goes through `ctx.effect`/`ctx.on`, so
 * disabling the plugin removes tools, the prompt section, the skill provider
 * and the listeners together.
 */
export function apply(ctx, config = {}) {
  const logger = service(ctx, 'logger') ?? null;
  const log = (level, ...args) => {
    const fn = logger?.[level];
    if (typeof fn === 'function') fn.call(logger, LOG_PREFIX, ...args);
  };

  let engine;
  try {
    engine = createEngine(config, {
      resolveCwd: (exec) => {
        try {
          const id = exec?.agent?.id;
          const session = id ? service(ctx, 'sessions')?.get?.(id) : undefined;
          const workingDirectory = service(ctx, 'workingDirectory');
          const fromService = session && workingDirectory?.get?.(session);
          return fromService || session?.header?.cwd || process.cwd();
        } catch {
          return process.cwd();
        }
      },
      invalidateSkills: () => {
        try {
          catalogControl?.invalidate?.();
        } catch {
          /* best effort */
        }
      },
      stream: (request) => {
        const llm = service(ctx, 'llm');
        if (!llm?.stream) throw new Error('llm service unavailable');
        return llm.stream(request);
      },
      getSessionQuery: () => service(ctx, 'sessionQuery'),
      approval: {
        ask: async ({ toolName, reason, exec, risk, kind, proposalId } = {}) => {
          let approvalService;
          try { approvalService = service(ctx, 'approval'); } catch { return 'unavailable'; }
          if (!approvalService?.request) return 'unavailable';
          if (exec?.signal?.aborted) return 'unavailable';
          const timeoutMs = resolveApprovalTimeoutMs(config);
          let timer = null;
          let onAbort = null;
          try {
            const request = approvalService.request({
              agent: exec?.agent,
              toolName,
              callId: exec?.callId,
              reason,
              displayReason: { en: reason, zh: reason },
              signal: exec?.signal,
              risk: risk ?? 'high',
              kind: kind ?? null,
              proposalId: proposalId ?? null,
              metadata: { risk: risk ?? 'high', kind: kind ?? null, proposalId: proposalId ?? null },
            });
            const guards = [
              Promise.resolve(request).then((v) => ({ kind: 'result', value: v }), () => ({ kind: 'exception' })),
              new Promise((resolve) => {
                timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
                if (typeof timer?.unref === 'function') timer.unref();
              }),
            ];
            if (exec?.signal?.addEventListener) {
              guards.push(new Promise((resolve) => {
                onAbort = () => resolve({ kind: 'aborted' });
                exec.signal.addEventListener('abort', onAbort, { once: true });
              }));
            }
            const first = await Promise.race(guards);
            if (first.kind !== 'result') return 'unavailable';
            return normalizeApprovalOutcome(first.value);
          } catch {
            return 'unavailable';
          } finally {
            if (timer) clearTimeout(timer);
            if (onAbort) exec?.signal?.removeEventListener?.('abort', onAbort);
          }
        },
      },
    });
  } catch (error) {
    log('error', 'initialisation failed', error);
    throw error;
  }

  let catalogControl = null;
  const agentSections = new Map();

  void engine
    .init()
    .then((snapshot) => {
      log('info', `ready · ${snapshot.tokenizer.kind} · ${snapshot.counts.memories} memories · ${snapshot.counts.skills} skills`);
      if (snapshot.tokenizer.kind !== 'jieba') {
        log('warn', `tokenizer degraded to bigram (${snapshot.tokenizer.reason})`);
      }
    })
    .catch((error) => log('error', 'tokenizer init failed', error));

  // Registrations are re-runnable: if a service is not visible yet (cold boot
  // with an isolated bundle context), `sweep()` registers whatever appeared.
  const registered = { tools: false, skills: false, commands: false, systemPrompt: false };

  const registerTools = () => {
    if (registered.tools) return;
    const tools = service(ctx, 'tools');
    if (!tools?.register) return;
    ctx.effect(() => {
      const disposers = engine.toolset.definitions.map((definition) => tools.register(definition));
      return () => disposers.forEach((dispose) => dispose());
    });
    registered.tools = true;
  };

  const registerSkills = () => {
    if (registered.skills) return;
    const skills = service(ctx, 'skills');
    if (!skills?.registerProvider || !engine.cfg.skills.enabled) return;
    ctx.effect(() =>
      skills.registerProvider((control) => {
        catalogControl = control;
        return engine.skillProvider;
      }),
    );
    registered.skills = true;
  };

  const registerCommands = () => {
    if (registered.commands) return;
    const commands = service(ctx, 'commands');
    if (!commands?.register) return;
    ctx.effect(() =>
      commands.register(
        createEvolveCommand({
          db: engine.db,
          cfg: engine.cfg,
          tokenizer: engine.tokenizer,
          clock: engine.clock ?? (() => Date.now()),
          engine,
        }),
      ),
    );
    registered.commands = true;
  };

  const registerPromptSection = () => {
    if (registered.systemPrompt) return;
    if (!service(ctx, 'systemPrompt')?.section) return;
    ctx.on?.('agent/created', (payload) => {
      const agent = payload?.agent;
      if (!agent?.id) return undefined;
      const id = agent.id;
      try {
        engine.resolveProject({ agent: { id } });
        const scoped = safeProperty(agent.ctx, 'systemPrompt') ?? service(ctx, 'systemPrompt');
        if (!scoped?.section) return undefined;
        const dispose = scoped.section({
          name: SECTION_NAME,
          order: SECTION_ORDER,
          text: () => engine.injectionText(id),
        });
        agentSections.set(id, dispose);
      } catch (error) {
        log('warn', 'failed to register prompt section', error);
      }
      return undefined;
    });
    ctx.on?.('agent/disposed', (payload) => {
      const id = payload?.agent?.id;
      if (!id) return;
      const dispose = agentSections.get(id);
      if (dispose) {
        try {
          dispose();
        } catch {
          /* session already detached */
        }
        agentSections.delete(id);
      }
    });
    registered.systemPrompt = true;
  };

  // Session events --------------------------------------------------------
  ctx.on?.('session/event', (session, event) => {
    try {
      const id = session?.id;
      if (!id || !event) return;
      const project = engine.resolveProject({ agent: { id } });
      if (event.type === 'turn/start') {
        engine.trajectory.onTurnStart(id, event.data);
      } else if (event.type === 'user/message') {
        const parsed = engine.trajectory.onUserMessage(id, event.data);
        if (parsed.isHuman && parsed.text) engine.noteUserMessage(id, parsed.text);
      } else if (event.type === 'tool/call') {
        engine.trajectory.onToolCall(id, {
          callId: event.data?.callId,
          name: event.data?.name,
          arguments: event.data?.arguments,
          turn: event.data?.turn,
          at: event.ts,
        });
      } else if (event.type === 'assistant/message') {
        const text = messageText(event.data?.message);
        if (text) engine.trajectory.onAssistantMessage(id, text);
        engine.noteUsage(id, event.data?.message, event.data);
      } else if (event.type === 'tool/result') {
        const toolName = event.data?.message?.toolName ?? event.data?.name ?? 'tool';
        const callId = event.data?.message?.callId ?? event.data?.callId;
        const isError = Boolean(event.data?.message?.isError || event.data?.error);
        engine.trajectory.onToolResult(id, {
          callId,
          name: toolName,
          isError,
          error: event.data?.error,
          at: event.ts,
        });
        engine.noteToolResult(id, { name: toolName, error: event.data?.error });
      } else if (event.type === 'turn/end') {
        let snap = null;
        try {
          const projections = service(ctx, 'sessionProjections');
          if (projections?.snapshot && session?.readonlyView) {
            snap = projections.snapshot(session, ['sessionStats', 'turnOutline']);
          }
        } catch {
          snap = null;
        }
        engine.trajectory.onTurnEnd(id, {
          projectId: project.projectId,
          turn: event.data?.turn,
          reason: event.data?.reason,
          statsSnapshot: snap?.values?.sessionStats ?? null,
          outlineSnapshot: snap?.values?.turnOutline ?? null,
          now: event.ts,
        });
        engine.noteTurn(id, project.projectId, 1);
      } else if (event.type === 'feedback/message-put') {
        engine.noteFeedback(id, event.data?.item);
      }
    } catch (error) {
      log('warn', 'session/event handling failed', error);
    }
  });

  // Idle tracking for the scheduler ---------------------------------------
  const runningAgents = new Set();
  ctx.on?.('agent/status', (payload) => {
    const id = payload?.agent?.id;
    if (!id) return;
    if (payload.status === 'running') runningAgents.add(id);
    else runningAgents.delete(id);
  });

  // Immediate reflection on session close ---------------------------------
  ctx.on?.('agent/disposed', (payload) => {
    const id = payload?.agent?.id;
    if (!id) return;
    runningAgents.delete(id);
    engine.flushSessionSkills(id);
    const cleanup = () => {
      engine.trajectory.clearSession(id);
      engine.state.projects.delete(id);
      engine.state.queries.delete(id);
      engine.state.cache.delete(id);
      engine.state.injected.delete(id);
      engine.state.lastTurnSkills.delete(id);
    };
    if (!engine.cfg.reflect.enabled || !engine.cfg.reflect.onSessionEnd) {
      cleanup();
      return;
    }
    if (engine.aux?.available) {
      void engine
        .reflectNowAsync(id)
        .then((outcome) => {
          if (!outcome.skipped && outcome.proposals?.length) {
            log('info', `session ${id}: ${outcome.proposals.length} reflection proposal(s)`);
          }
        })
        .catch((error) => log('warn', 'session reflection failed', error))
        .finally(cleanup);
      return;
    }
    try {
      const outcome = engine.reflectNow(id);
      if (!outcome.skipped && outcome.proposals?.length) {
        log('info', `session ${id}: ${outcome.proposals.length} reflection proposal(s)`);
      }
    } catch (error) {
      log('warn', 'session reflection failed', error);
    } finally {
      cleanup();
    }
  });

  // Tool output compression -----------------------------------------------
  // Runs after every other listener accepted the result, so we only transform
  // what the rest of the pipeline already agreed on.
  ctx.on?.('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    try {
      if (!engine.cfg.ledger.compressToolOutputs) return decision;
      if (decision?.kind !== 'accept' || !Array.isArray(decision.content)) return decision;
      if (result?.isError) return decision;
      const name = String(exec?.name ?? '');
      if (!name || name.startsWith('evolve_') || NO_COMPRESS.has(name)) return decision;

      let original = 0;
      let actual = 0;
      let changed = false;
      const content = decision.content.map((block) => {
        if (!block || block.type !== 'text' || typeof block.text !== 'string') return block;
        original += block.text.length;
        const compressed = compressText(block.text, {
          keepHead: engine.cfg.ledger.keepHead,
          keepTail: engine.cfg.ledger.keepTail,
        });
        actual += compressed.text.length;
        if (!compressed.compressed) return block;
        changed = true;
        return { ...block, text: compressed.text };
      });
      if (!changed) return decision;

      recordToolOutput(engine.db, engine.cfg, {
        toolName: name,
        callId: String(exec?.callId ?? ''),
        sessionId: exec?.agent?.id ?? null,
        originalChars: original,
        actualChars: actual,
        at: Date.now(),
      });
      return { ...decision, content };
    } catch (error) {
      log('warn', 'tool output compression skipped', error);
      return decision;
    }
  });

  // Turn boundary: queue reflection every N turns without blocking the close.
  ctx.on?.('agent/turn-stopping', (payload) => {
    try {
      const id = payload?.agent?.id;
      const turn = Number(payload?.turn) || 0;
      if (!id || !turn) return;
      const everyNTurns = Number(engine.cfg.reflect.everyNTurns) || 0;
      if (!engine.cfg.reflect.enabled || everyNTurns <= 0) return;
      if (turn % everyNTurns !== 0) return;
      engine.enqueueReflect(id, turn);
    } catch (error) {
      log('warn', 'turn-stopping enqueue failed', error);
    }
  });

  // Scheduler backstop ----------------------------------------------------
  ctx.effect(() => {
    if (!engine.cfg.scheduler.enabled) return () => {};
    const intervalMs = engine.cfg.scheduler.interval_minutes * 60_000;
    let ticking = false;
    const tick = async () => {
      if (ticking) return;
      ticking = true;
      try {
        const result = await engine.scheduler.run({
          forced: false,
          isIdle: runningAgents.size === 0,
          pressure: runningAgents.size > 0 ? 1 : 0,
          reason: 'tick',
        });
        if (result.status === 'ran' && (result.done > 0 || result.deferred > 0)) {
          log('info', `scheduler: ${result.done} done, ${result.deferred} deferred, ${result.failed} failed`);
        }
      } catch (error) {
        log('warn', 'scheduler cycle failed', error);
      } finally {
        ticking = false;
      }
    };
    const timer = setInterval(() => void tick(), intervalMs);
    if (typeof timer?.unref === 'function') timer.unref();
    return () => clearInterval(timer);
  });

  // Flush ----------------------------------------------------------------
  ctx.on?.('session/flush', () => {
    try {
      engine.db.checkpoint('PASSIVE');
    } catch (error) {
      log('warn', 'checkpoint failed', error);
    }
  });

  const sweep = () => {
    registerTools();
    registerSkills();
    registerCommands();
    registerPromptSection();
    return { ...registered };
  };
  engine.sweep = sweep;
  sweep();
  for (const delay of [1000, 3000, 8000]) {
    try {
      const timer = setTimeout(() => {
        try {
          sweep();
        } catch (error) {
          log('warn', 'late service sweep failed', error);
        }
      }, delay);
      if (typeof timer?.unref === 'function') timer.unref();
    } catch {
      /* timers unavailable */
    }
  }

  // Settings page routes --------------------------------------------------
  // The page lives on the bundle's Plugins page (client half); these routes are
  // its data and its mutations. Mounting is best effort: a profile without a
  // web server keeps every other surface working.
  let panelMounted = false;
  try {
    panelMounted = installPanelRoutes({ ctx, engine, service, log });
    if (!panelMounted) log('info', 'settings page: no web server yet, routes skipped');
  } catch (error) {
    log('warn', 'settings page routes failed', error);
  }

  // Durable witness: which services were actually present for this activation.
  // Without it a cold-boot registration gap leaves no trace anywhere.
  const serviceSnapshot = {
    tools: registered.tools,
    skills: registered.skills,
    systemPrompt: registered.systemPrompt,
    commands: registered.commands,
    available: {
      tools: Boolean(service(ctx, 'tools')?.register),
      skills: Boolean(service(ctx, 'skills')?.registerProvider),
      systemPrompt: Boolean(service(ctx, 'systemPrompt')?.section),
      commands: Boolean(service(ctx, 'commands')?.register),
      approval: Boolean(service(ctx, 'approval')?.request),
      llm: Boolean(service(ctx, 'llm')?.stream),
      sessions: Boolean(service(ctx, 'sessions')?.get),
      workingDirectory: Boolean(service(ctx, 'workingDirectory')?.get),
      webServer: Boolean(service(ctx, 'webServer')?.register),
      configEditor: Boolean(service(ctx, 'configEditor')?.edit),
      panel: panelMounted,
    },
    viaProperty: Boolean(safeProperty(ctx, 'tools') || safeProperty(ctx, 'skills')),
  };
  engine.services = serviceSnapshot;
  try {
    audit(engine.db, {
      at: Date.now(),
      actor: 'system',
      action: 'plugin.apply',
      decision: 'applied',
      note: JSON.stringify(serviceSnapshot),
      meta: { version: pluginVersion(), tools: engine.toolset.definitions.length },
    });
  } catch (error) {
    log('warn', 'apply audit failed', error);
  }
  if (!serviceSnapshot.tools || !serviceSnapshot.skills) {
    log('error', 'service wiring incomplete at apply time', serviceSnapshot);
  }

  // Teardown -------------------------------------------------------------
  ctx.effect(() => () => {
    for (const dispose of agentSections.values()) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
    agentSections.clear();
    try {
      engine.close();
    } catch (error) {
      log('warn', 'database close failed', error);
    }
  });

  return engine;
}

export default { name: 'dsh-evolve-ultimate', inject, apply };
