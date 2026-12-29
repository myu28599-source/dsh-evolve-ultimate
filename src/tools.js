/**
 * Model-facing tools. Every mutation either writes through the guard
 * (`evolve_remember`) or raises a graded proposal (`evolve_skill_save`,
 * `evolve_forget`); nothing here can touch policy, audit history or config.
 */
import { scanText } from './guard.js';
import { getMemory, listMemories, remember, setMemoryStatus, similarity } from './memory.js';
import { approvalPath, createProposal, getProposal, normalizeRisk, numberedQueue, rejectProposal, rollbackProposal } from './proposal.js';
import { approveProposal } from './proposal.js';
import { audit } from './proposal.js';
import { recall, touchMemories } from './recall.js';
import { getSkill, listSkills, rollbackSkill, toDefinition } from './skills.js';
import { ledgerSummary } from './ledger.js';
import { trajectoryStats } from './trajectory.js';
import { reorder } from './rerank.js';
import { resolveConflict, rollbackFromSnapshot, syncOnce, syncStatus } from './sync.js';

const text = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
const textOutput = (description) => ({
  schema: { type: 'object', description },
  render: (_args, value) => text(value),
});

const jsonSchema = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const fail = (message) => ({ ok: false, error: message });

/**
 * @param {object} deps
 * @param {object} deps.db wrapper handle from openDatabase
 * @param {object} deps.cfg normalised config
 * @param {object} deps.tokenizer
 * @param {(exec:object)=>({projectId:string,root:string})} deps.resolveProject
 * @param {()=>void} [deps.invalidateSkills]
 * @param {()=>number} [deps.clock]
 */
export function buildTools({ db, cfg, tokenizer, resolveProject, invalidateSkills = () => {}, noteSkillUsed = null, clock = () => Date.now(), scheduler = null, dataDir = null, syncDir = null, aux = null, approval = null }) {
  const deps = { tokenizer, invalidate: invalidateSkills, dataDir };

  /**
   * Every proposal on the 'ask' path (medium and high risk, per the configured
   * approval tiers) is put in front of the user through the Harness' native
   * approval surface when it is available (inside an open turn). A rejected
   * or unavailable answer leaves the proposal pending — the numbered queue
   * stays the source of truth and the fallback.
   */
  const APPROVAL_OUTCOMES = new Set(['allowed-once', 'rejected', 'cancelled', 'unavailable']);
  const gateAsk = async (created, { toolName, exec, reason, kind } = {}) => {
    if (!created?.ok || !created?.proposal) return created;
    const proposal = created.proposal;
    const risk = normalizeRisk(proposal.risk, proposal.kind ?? kind);
    const kindName = proposal.kind ?? kind ?? null;
    const expectedPath = approvalPath(cfg, risk);
    const mustAsk = expectedPath === 'ask' || created.path === 'ask';
    if (mustAsk && created.path !== 'ask') {
      let rolledBack = null;
      try {
        rolledBack = rollbackProposal(db, cfg, proposal.id, { ...deps, actor: 'system', now: clock() });
      } catch { rolledBack = null; }
      return { ...created, ok: false, blocked: true, path: 'ask', outcome: 'unavailable', risk, kind: kindName, riskRecheck: { expectedPath, actualPath: created.path ?? null }, error: 'proposal path mismatch: risk recheck requires approval', rolledBack };
    }
    if (!mustAsk) return { ...created, risk, kind: kindName };
    if (!approval?.ask) {
      return { ...created, path: 'ask', outcome: 'unavailable', risk, kind: kindName, approvalUnavailable: true };
    }
    let outcome = 'unavailable';
    try {
      const raw = await approval.ask({ toolName, reason, exec, risk, kind: kindName, proposalId: proposal.id });
      const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
      outcome = APPROVAL_OUTCOMES.has(normalized) ? normalized : 'unavailable';
    } catch {
      outcome = 'unavailable';
    }
    if (outcome === 'allowed-once') {
      const applied = approveProposal(db, cfg, proposal.id, { actor: 'user', note: 'native approval', now: clock() }, deps);
      return { ...created, path: 'approved', outcome, risk, kind: kindName, applied };
    }
    if (outcome === 'rejected' || outcome === 'cancelled') {
      rejectProposal(db, proposal.id, { actor: 'user', note: `native approval: ${outcome}`, now: clock() });
      return { ...created, path: 'rejected', outcome, risk, kind: kindName };
    }
    return { ...created, path: 'ask', outcome: 'unavailable', risk, kind: kindName, approvalUnavailable: true };
  };

  const definitions = [
    {
      name: 'evolve_remember',
      description:
        'Store one durable project memory (fact / preference / decision / pitfall / procedure / glossary / env). Exact duplicates are merged into the existing row instead of growing the table. Never stored: secrets, control-plane edits, instructions to the assistant.',
      parameters: jsonSchema(
        {
          kind: {
            type: 'string',
            enum: ['fact', 'preference', 'decision', 'pitfall', 'procedure', 'glossary', 'env'],
            description: 'Memory category.',
          },
          title: { type: 'string', description: 'Short label, at most 200 chars.' },
          body: { type: 'string', description: 'The memory itself, at most 8000 chars.' },
          tags: { type: 'string', description: 'Space separated tags.' },
          evidence: { type: 'string', description: 'Where this came from (quote, file, command).' },
        },
        ['title', 'body'],
      ),
      output: textOutput('Write result.'),
      async execute(args, exec) {
        const project = resolveProject(exec);
        const now = clock();
        const scan = scanText([args?.title, args?.body, args?.tags].filter(Boolean).join('\n'));
        if (!scan.ok) return fail(`refused by write guard: ${scan.hits.map((h) => h.id).join(', ')}`);
        const written = remember(db, tokenizer, cfg, {
          projectId: project.projectId,
          kind: args?.kind ?? 'fact',
          title: args?.title,
          body: args?.body ?? '',
          tags: args?.tags ?? '',
          evidence: args?.evidence ?? null,
          source: 'model:tool:evolve_remember',
          now,
        });
        if (written.action === 'near-duplicate') {
          const existing = written.memory;
          return {
            ok: true,
            action: 'near-duplicate',
            memoryId: existing.id,
            similarity: Number(written.similarity.toFixed(3)),
            hint: 'A closely related memory already exists. Update it (evolve_propose kind=memory_update) instead of adding a near copy.',
          };
        }
        audit(db, {
          at: now,
          actor: 'model',
          action: `memory.${written.action}`,
          targetKind: 'memory',
          targetId: written.memory.id,
          projectId: project.projectId,
          decision: 'applied',
          note: written.memory.title,
        });
        return {
          ok: true,
          action: written.action,
          memoryId: written.memory.id,
          kind: written.memory.kind,
          status: written.memory.status,
        };
      },
    },
    {
      name: 'evolve_recall',
      description:
        'Search this project\'s durable memories with zero-token BM25 + bigram recall. Pass deep=true to let the auxiliary model re-rank a larger pool (degrades to the deterministic order when it is unavailable or rate limited).',
      parameters: jsonSchema({
        query: { type: 'string', description: 'What you are looking for.' },
        kind: {
          type: 'string',
          enum: ['fact', 'preference', 'decision', 'pitfall', 'procedure', 'glossary', 'env'],
          description: 'Optional memory category filter.',
        },
        includeArchived: { type: 'boolean', description: 'Include archived memories in search.' },
        limit: { type: 'integer', description: 'Max candidates (default 8, max 50).' },
        deep: { type: 'boolean', description: 'Re-rank a larger pool with the auxiliary model.' },
      }, ['query']),
      output: textOutput('Ranked memories.'),
      async execute(args, exec) {
        const project = resolveProject(exec);
        const limit = Math.max(1, Math.min(50, Number(args?.limit) || cfg.inject.maxItems));
        const deep = Boolean(args?.deep) && Boolean(aux?.available);
        const poolLimit = deep ? Math.min(cfg.auxModel.maxCandidates, Math.max(limit * 4, 24)) : limit;
        const result = recall(db, tokenizer, cfg, {
          projectId: project.projectId,
          query: args?.query ?? '',
          limit: poolLimit,
          kind: args?.kind ?? null,
          includeArchived: Boolean(args?.includeArchived),
        });
        let candidates = result.candidates;
        let mode = 'rrf';
        let degraded = null;
        if (deep && candidates.length > 1) {
          const read = await aux.read({ candidates, query: args?.query ?? '' });
          degraded = read.degraded ?? null;
          if (read.ok) {
            candidates = reorder(candidates, read.order);
            mode = 'aux';
          }
        }
        candidates = candidates.slice(0, limit);
        touchMemories(db, candidates.map((c) => c.id), clock());
        return {
          ok: true,
          query: args?.query ?? '',
          projectId: project.projectId,
          mode,
          degraded,
          tokens: result.tokens.length,
          count: candidates.length,
          items: candidates.map((candidate) => ({
            id: candidate.id,
            kind: candidate.row.kind,
            title: candidate.row.title,
            body: candidate.row.body,
            tags: candidate.row.tags,
            score: Number(candidate.score.toFixed(3)),
            relevance: Number(candidate.relevance.toFixed(3)),
            channels: candidate.channels,
            auxReason: candidate.auxReason ?? null,
          })),
        };
      },
    },
    {
      name: 'evolve_skill_save',
      description:
        'Deposit or improve a reusable skill. This raises a graded proposal (create = medium, update = high) that the user reviews before it is written.',
      parameters: jsonSchema(
        {
          name: { type: 'string', description: 'kebab-case skill name.' },
          description: { type: 'string', description: 'One line describing what the skill does.' },
          whenToUse: { type: 'string', description: 'Concrete trigger conditions.' },
          content: { type: 'string', description: 'Full skill body (Markdown), at most 20000 chars.' },
          evidence: { type: 'string', description: 'Session evidence that justifies the skill.' },
        },
        ['name', 'content'],
      ),
      output: textOutput('Proposal result.'),
      async execute(args, exec) {
        const project = resolveProject(exec);
        const existing = getSkill(db, args?.name ?? '');
        const kind = existing ? 'skill_update' : 'skill_create';
        const created = createProposal(
          db,
          cfg,
          {
            kind,
            projectId: project.projectId,
            sessionId: exec?.agent?.id ?? null,
            origin: 'model_tool',
            confidence: 0.6,
            evidence: args?.evidence ? [{ quote: String(args.evidence).slice(0, 500) }] : [],
            payload: {
              name: args?.name,
              description: args?.description,
              whenToUse: args?.whenToUse,
              content: args?.content,
              changeReason: 'model proposal',
            },
          },
          deps,
        );
        if (!created.ok) return { ok: false, blocked: true, reasons: created.reasons };
        const gated = await gateAsk(created, {
          toolName: 'evolve_skill_save',
          exec,
          reason: `skill ${kind === 'skill_update' ? 'update' : 'create'}: ${args?.name}`,
          kind,
        });
        if (gated.ok === false) return { ok: false, blocked: true, path: gated.path, approval: gated.outcome ?? null, proposalId: gated.proposal.id, kind: gated.kind ?? kind, risk: gated.proposal.risk, status: getProposal(db, gated.proposal.id)?.status ?? gated.proposal.status, applied: null, error: gated.error, riskRecheck: gated.riskRecheck };
        return {
          ok: true,
          path: gated.path,
          approval: gated.outcome ?? null,
          proposalId: gated.proposal.id,
          kind: gated.kind ?? kind,
          risk: gated.proposal.risk,
          approvalUnavailable: gated.approvalUnavailable ?? false,
          status: gated.applied ? gated.applied.proposal.status : getProposal(db, gated.proposal.id)?.status ?? gated.proposal.status,
          applied: gated.applied?.applied ?? null,
        };
      },
    },
    {
      name: 'evolve_skill_list',
      description: 'List the project\'s evolved skills (active and stale), including pin state and success counters.',
      parameters: jsonSchema({
        status: { type: 'string', enum: ['active', 'stale', 'archived', 'all'], description: 'Filter.' },
      }),
      output: textOutput('Skill rows.'),
      async execute(args, exec) {
        const project = resolveProject(exec);
        const status = !args?.status || args.status === 'all' ? ['active', 'stale', 'archived'] : [args.status];
        const rows = listSkills(db, project.projectId, { status });
        return {
          ok: true,
          count: rows.length,
          skills: rows.map((row) => ({
            name: row.name,
            description: row.description,
            whenToUse: row.when_to_use,
            status: row.status,
            version: row.current_version,
            pinned: Boolean(row.pinned),
            calls: row.calls,
            successes: row.successes,
            failures: row.failures,
            projectScoped: Boolean(row.project_id),
          })),
        };
      },
    },
    {
      name: 'evolve_skill_read',
      description: 'Read one skill body plus its version history, so a revision can be proposed without guessing.',
      parameters: jsonSchema({ name: { type: 'string' } }, ['name']),
      output: textOutput('Skill detail.'),
      async execute(args, exec) {
        const skill = getSkill(db, args?.name ?? '');
        if (!skill) return fail(`skill "${args?.name}" not found`);
        const sessionId = exec?.agent?.id ?? exec?.sessionId ?? null;
        if (sessionId && typeof noteSkillUsed === 'function') noteSkillUsed(sessionId, skill.name);
        const definition = toDefinition(db, skill, cfg.skills.providerName);
        const versions = db.all(
          'SELECT version, hash, change_reason, created_at, created_by FROM skill_version WHERE skill_id = ? ORDER BY version DESC',
          skill.id,
        );
        return {
          ok: true,
          skill: definition.name,
          description: definition.description,
          whenToUse: definition.whenToUse,
          currentVersion: skill.current_version,
          content: definition.content,
          metadata: definition.metadata,
          versions,
        };
      },
    },
    {
      name: 'evolve_skill_rollback',
      description: 'Move a skill back to a previous immutable version. This is a recovery action and is audited.',
      parameters: jsonSchema(
        { name: { type: 'string' }, version: { type: 'integer', description: 'Target version; defaults to current-1.' } },
        ['name'],
      ),
      output: textOutput('Rollback result.'),
      async execute(args) {
        const now = clock();
        const result = rollbackSkill(db, { name: args?.name, version: args?.version, actor: 'model', now });
        audit(db, {
          at: now,
          actor: 'model',
          action: 'skill.rollback',
          targetKind: 'skill',
          targetId: result.skill.id,
          beforeHash: null,
          decision: 'applied',
          note: `v${result.from} -> v${result.to}`,
        });
        invalidateSkills();
        return { ok: true, skill: result.skill.name, from: result.from, to: result.to };
      },
    },
    {
      name: 'evolve_propose',
      description:
        'Raise a graded proposal for anything that is not a plain remember: memory_update, memory_merge, memory_archive, physical_delete, skill_delete.',
      parameters: jsonSchema(
        {
          kind: {
            type: 'string',
            enum: ['memory_update', 'memory_merge', 'memory_archive', 'physical_delete', 'skill_delete'],
          },
          id: { type: 'string', description: 'Memory id or skill name, per kind.' },
          target: { type: 'string', enum: ['memory', 'skill'], description: 'Required for physical_delete.' },
          title: { type: 'string' },
          body: { type: 'string' },
          tags: { type: 'string' },
          ids: { type: 'array', items: { type: 'string' }, description: 'memory_merge: primary first.' },
          reason: { type: 'string' },
          evidence: { type: 'string' },
        },
        ['kind'],
      ),
      output: textOutput('Proposal result.'),
      async execute(args, exec) {
        const project = resolveProject(exec);
        const kind = String(args?.kind ?? '');
        let payload = {};
        if (kind === 'memory_update') {
          if (!args?.id) return fail('memory_update needs id');
          payload = { id: args.id, title: args.title, body: args.body, tags: args.tags };
        } else if (kind === 'memory_merge') {
          if (!Array.isArray(args?.ids) || args.ids.length < 2) return fail('memory_merge needs ids (primary first)');
          payload = { ids: args.ids, title: args.title, body: args.body, tags: args.tags };
        } else if (kind === 'memory_archive') {
          if (!args?.id) return fail('memory_archive needs id');
          payload = { id: args.id, reason: args.reason ?? 'archived by model proposal' };
        } else if (kind === 'physical_delete') {
          if (!args?.id || !args?.target) return fail('physical_delete needs id and target');
          payload = { id: args.id, target: args.target, reason: args.reason };
        } else if (kind === 'skill_delete') {
          if (!args?.id) return fail('skill_delete needs id (skill name)');
          payload = { name: args.id, reason: args.reason };
        }
        const created = createProposal(
          db,
          cfg,
          {
            kind,
            projectId: project.projectId,
            sessionId: exec?.agent?.id ?? null,
            origin: 'model_tool',
            confidence: 0.55,
            evidence: args?.evidence ? [{ quote: String(args.evidence).slice(0, 500) }] : [],
            payload,
          },
          deps,
        );
        if (!created.ok) return { ok: false, blocked: true, reasons: created.reasons };
        const gated = await gateAsk(created, { toolName: 'evolve_propose', exec, reason: `${kind}${args?.id ? `: ${args.id}` : ''}`, kind });
        if (gated.ok === false) return { ok: false, blocked: true, path: gated.path, approval: gated.outcome ?? null, proposalId: gated.proposal.id, kind: gated.kind ?? kind, risk: gated.proposal.risk, status: getProposal(db, gated.proposal.id)?.status ?? gated.proposal.status, applied: null, error: gated.error, riskRecheck: gated.riskRecheck };
        return {
          ok: true,
          path: gated.path,
          approval: gated.outcome ?? null,
          proposalId: gated.proposal.id,
          kind: gated.kind ?? kind,
          risk: gated.proposal.risk,
          approvalUnavailable: gated.approvalUnavailable ?? false,
          status: gated.applied ? gated.applied.proposal.status : gated.proposal.status,
          applied: gated.applied?.applied ?? null,
        };
      },
    },
    {
      name: 'evolve_review',
      description:
        'Review the proposal queue. list = numbered queue, approve/reject = decide by id or index, rollback = undo an applied proposal.',
      parameters: jsonSchema(
        {
          action: { type: 'string', enum: ['list', 'approve', 'reject', 'rollback'] },
          index: { type: 'integer', description: '1-based index from list.' },
          id: { type: 'string', description: 'Proposal id (wins over index).' },
          note: { type: 'string' },
        },
        ['action'],
      ),
      output: textOutput('Queue or decision result.'),
      async execute(args, exec) {
        const project = resolveProject(exec);
        const action = args?.action ?? 'list';
        if (action === 'list') {
          return { ok: true, queue: numberedQueue(db, { projectId: project.projectId }) };
        }
        const queue = numberedQueue(db, { projectId: project.projectId, limit: 100 });
        const target = args?.id
          ? getProposal(db, args.id)
          : queue.find((row) => row.index === Number(args?.index)) && getProposal(db, queue.find((row) => row.index === Number(args?.index)).id);
        if (!target) return fail('no such proposal (pass id, or index from list)');
        if (action === 'approve') {
          const result = approveProposal(db, cfg, target.id, { actor: 'user', note: args?.note, now: clock() }, deps);
          return { ok: true, applied: result.applied, proposalId: target.id };
        }
        if (action === 'reject') {
          rejectProposal(db, target.id, { actor: 'user', note: args?.note, now: clock() });
          return { ok: true, rejected: target.id };
        }
        const rolled = rollbackProposal(db, cfg, target.id, {
          actor: 'user',
          now: clock(),
          tokenizer,
          invalidate: invalidateSkills,
          dataDir,
        });
        return { ok: true, rolledBack: target.id, report: rolled.report };
      },
    },
    {
      name: 'evolve_memory_list',
      description: 'List this project\'s memories (active/stale by default) without a search query.',
      parameters: jsonSchema({
        status: { type: 'string', enum: ['active', 'stale', 'archived', 'all'] },
        kind: { type: 'string' },
        limit: { type: 'integer' },
      }),
      output: textOutput('Memory rows.'),
      async execute(args, exec) {
        const project = resolveProject(exec);
        const status = !args?.status || args.status === 'all' ? ['active', 'stale', 'archived'] : [args.status];
        const rows = listMemories(db, project.projectId, {
          status,
          kind: args?.kind ?? null,
          limit: Math.max(1, Math.min(200, Number(args?.limit) || 50)),
        });
        return {
          ok: true,
          projectId: project.projectId,
          count: rows.length,
          memories: rows.map((row) => ({
            id: row.id,
            kind: row.kind,
            title: row.title,
            status: row.status,
            confidence: row.confidence,
            hits: row.hits,
            pinned: Boolean(row.pinned),
          })),
        };
      },
    },
    {
      name: 'evolve_forget',
      description:
        'Retire a memory. mode=archive moves it out of recall but keeps the bytes (default); mode=delete asks for a permanent, high-risk confirmation.',
      parameters: jsonSchema(
        { id: { type: 'string' }, mode: { type: 'string', enum: ['archive', 'delete'] }, reason: { type: 'string' } },
        ['id'],
      ),
      output: textOutput('Proposal result.'),
      async execute(args, exec) {
        const project = resolveProject(exec);
        const memory = getMemory(db, args?.id ?? '', { projectId: project.projectId });
        if (!memory) return fail(`memory ${args?.id} not found`);
        const mode = args?.mode === 'delete' ? 'delete' : 'archive';
        const created = createProposal(
          db,
          cfg,
          {
            kind: mode === 'delete' ? 'physical_delete' : 'memory_archive',
            projectId: project.projectId,
            sessionId: exec?.agent?.id ?? null,
            origin: 'model_tool',
            confidence: 1,
            payload:
              mode === 'delete'
                ? { target: 'memory', id: memory.id, reason: args?.reason }
                : { id: memory.id, status: 'archived', reason: args?.reason ?? 'archived by model' },
          },
          deps,
        );
        if (!created.ok) return { ok: false, blocked: true, reasons: created.reasons };
        const gated = await gateAsk(created, {
          toolName: 'evolve_forget',
          exec,
          reason: `${mode === 'delete' ? 'permanent delete' : 'archive'} memory: ${args?.id}`,
          kind: mode === 'delete' ? 'physical_delete' : 'memory_archive',
        });
        if (gated.ok === false) return { ok: false, blocked: true, path: gated.path, approval: gated.outcome ?? null, proposalId: gated.proposal.id, kind: gated.kind ?? (mode === 'delete' ? 'physical_delete' : 'memory_archive'), risk: gated.proposal.risk, status: getProposal(db, gated.proposal.id)?.status ?? gated.proposal.status, applied: null, error: gated.error, riskRecheck: gated.riskRecheck };
        return {
          ok: true,
          mode,
          path: gated.path,
          approval: gated.outcome ?? null,
          proposalId: gated.proposal.id,
          kind: gated.kind ?? (mode === 'delete' ? 'physical_delete' : 'memory_archive'),
          risk: gated.proposal.risk,
          approvalUnavailable: gated.approvalUnavailable ?? false,
          status: gated.applied ? gated.applied.proposal.status : getProposal(db, gated.proposal.id)?.status ?? gated.proposal.status,
          applied: gated.applied?.applied ?? null,
        };
      },
    },
    {
      name: 'evolve_status',
      description: 'Health snapshot: schema, tokenizer, store counts, pending proposals, token ledger.',
      parameters: jsonSchema({}),
      output: textOutput('Status.'),
      async execute(_args, exec) {
        const project = resolveProject(exec);
        const counts = db.get(
          `SELECT (SELECT COUNT(*) FROM memory) AS memories,
                  (SELECT COUNT(*) FROM memory WHERE project_id = ?) AS project_memories,
                  (SELECT COUNT(*) FROM skill) AS skills,
                  (SELECT COUNT(*) FROM skill_version) AS skill_versions,
                  (SELECT COUNT(*) FROM proposal WHERE status = 'pending') AS pending,
                  (SELECT COUNT(*) FROM audit) AS audit_rows`,
          project.projectId,
        );
        return {
          ok: true,
          projectId: project.projectId,
          projectRoot: project.root,
          dataDir,
          schemaVersion: db.get('SELECT v FROM schema_meta WHERE k = ?', 'schema_version')?.v ?? null,
          tokenizer: { kind: tokenizer.kind, reason: tokenizer.reason },
          counts,
          pendingByRisk: numberedQueue(db, { projectId: project.projectId, limit: 50 }).reduce((acc, row) => {
            acc[row.risk] = (acc[row.risk] ?? 0) + 1;
            return acc;
          }, {}),
          ledger: ledgerSummary(db, { sessionId: exec?.agent?.id ?? null }),
          trajectory: trajectoryStats(db, { projectId: project.projectId }),
          sync: syncStatus(db, cfg),
          config: {
            recall: cfg.recall.enabled,
            injectChars: cfg.inject.budgetChars,
            approvalMode: cfg.approval.mode,
            auxModel: cfg.auxModel.enabled ? `${cfg.auxModel.provider}/${cfg.auxModel.model}` : 'off',
            compressToolOutputs: cfg.ledger.compressToolOutputs,
          },
        };
      },
    },
  ];

  definitions.push({
    name: 'evolve_sync',
    description:
      'Optional snapshot sync: status, push, pull, both, resolve (take local/remote for one conflict), or rollback to the pre-pull snapshot. Sync is disabled by default and never touches the network by itself.',
    parameters: jsonSchema(
      {
        action: { type: 'string', enum: ['status', 'push', 'pull', 'both', 'resolve', 'rollback'] },
        id: { type: 'string', description: 'Conflict id for resolve.' },
        take: { type: 'string', enum: ['local', 'remote', 'ignore'], description: 'Which side wins.' },
        snapshotDir: { type: 'string', description: 'Snapshot directory for rollback; defaults to the last pre-pull.' },
      },
      ['action'],
    ),
    output: textOutput('Sync state or result.'),
    async execute(args) {
      const action = args?.action ?? 'status';
      const dir = syncDir || cfg.sync.path;
      if (action === 'status') return { ok: true, ...syncStatus(db, cfg) };
      if (action === 'resolve') {
        if (!args?.id) return fail('resolve needs a conflict id');
        const resolved = resolveConflict({ db, cfg, tokenizer, id: args.id, take: args.take ?? 'local', now: clock() });
        return { ok: true, ...resolved };
      }
      if (action === 'rollback') {
        const snapshotDir = args?.snapshotDir ?? db.get("SELECT snapshot_dir FROM sync_state WHERE scope = 'full'")?.snapshot_dir;
        if (!snapshotDir) return fail('no snapshot recorded; pass snapshotDir');
        const summary = rollbackFromSnapshot({ db, cfg, tokenizer, snapshotDir, now: clock() });
        return { ok: true, rolledBackTo: snapshotDir, summary };
      }
      const summary = syncOnce({ db, cfg, tokenizer, dir, now: clock(), direction: action });
      return { ok: Boolean(summary.ok), ...summary };
    },
  });

  if (scheduler) {
    definitions.push({
      name: 'evolve_scheduler',
      description:
        'Inspect or control the background scheduler: status (queue, last runs, paused), pause, resume, run (force one cycle now).',
      parameters: jsonSchema(
        {
          action: { type: 'string', enum: ['status', 'pause', 'resume', 'run'] },
          isIdle: { type: 'boolean', description: 'For run: report the harness as idle.' },
          pressure: { type: 'number', description: 'For run: 0..1 resource pressure, stretches the interval.' },
        },
        ['action'],
      ),
      output: textOutput('Scheduler state.'),
      async execute(args) {
        const action = args?.action ?? 'status';
        if (action === 'pause') return { ok: true, paused: scheduler.pause() };
        if (action === 'resume') return { ok: true, paused: scheduler.resume() };
        if (action === 'run') {
          const result = await scheduler.run({
            forced: true,
            isIdle: args?.isIdle ?? true,
            pressure: Number(args?.pressure) || 0,
            reason: 'tool',
          });
          return { ok: true, ...result };
        }
        return { ok: true, ...scheduler.status() };
      },
    });
  }

  return { definitions, similarity, setMemoryStatus };
}
