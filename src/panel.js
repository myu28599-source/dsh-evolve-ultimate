/**
 * Settings-page panel: the data and the mutations behind the Evolve page.
 *
 * The page itself is the Client half (`client.js`) rendered on the bundle's
 * Plugins page (`plugins.bundle.config`). This module owns the Host side:
 *
 *   GET  /_dsh/evolve-ultimate/state   one full snapshot for the page
 *   POST /_dsh/evolve-ultimate/action  approve / reject / rollback / scheduler / archive
 *   POST /_dsh/evolve-ultimate/config  write the row's config through configEditor
 *
 * Every action reuses the same functions the agent tools and `/evolve` use, so
 * the page can never become a second decision path: the proposal gate, pin
 * protection and the irreversible-delete rule apply exactly the same way.
 */
import os from 'node:os';
import { audit, numberedQueue, createProposal, approveProposal, rejectProposal, rollbackProposal } from './proposal.js';
import { currentVersion, getSkill, listSkills, pinSkill, rollbackSkill, saveSkill } from './skills.js';
import { getMemory, pinMemory, setMemoryStatus } from './memory.js';
import { nativeSkillSummary, scanNativeSkills } from './native-skills.js';
import { sha1 } from './text.js';
import { pluginVersion } from './version.js';
import { ledgerSummary } from './ledger.js';
import { schedulerStatus } from './scheduler.js';
import { trajectoryStats } from './trajectory.js';
import { resolveConflict, rollbackFromSnapshot, syncOnce, syncStatus } from './sync.js';
import { normalizeConfig } from './config.js';
import { testAuxConnection } from './aux-openai.js';
import { auditNativeSkills, proposeNativeSkillReviews, proposeSkillUpdates } from './skill-audit.js';
import { listQuarantined, restoreNativeSkill } from './native-retire.js';
import { pendingDigest } from './reminders.js';
import { readVolatility, setMemoryVolatility, tierDays } from './volatility.js';
import { proposeSkillReviews } from './reflect.js';

export const ROUTES = {
  state: '/_dsh/evolve-ultimate/state',
  action: '/_dsh/evolve-ultimate/action',
  config: '/_dsh/evolve-ultimate/config',
};

/** Config keys the page may write, with type and range guards. */
const CONFIG_RULES = {
  'recall.enabled': { type: 'boolean' },
  'inject.budgetChars': { type: 'number', min: 200, max: 8000 },
  'inject.hardCapChars': { type: 'number', min: 400, max: 20000 },
  'auxModel.enabled': { type: 'boolean' },
  'auxModel.mode': { type: 'string', oneOf: ['agnes', 'host', 'custom'] },
  'auxModel.provider': { type: 'string', max: 64 },
  'auxModel.model': { type: 'string', max: 120 },
  'auxModel.fallback': { type: 'string', max: 32 },
  'auxModel.rpm': { type: 'number', min: 1, max: 120 },
  'auxModel.transport': { type: 'string', oneOf: ['host', 'openai'] },
  'auxModel.apiBase': { type: 'string', max: 300 },
  'auxModel.apiKeyEnv': { type: 'string', max: 64 },
  'auxModel.apiKey': { type: 'string', max: 512, secret: true },
  'scheduler.enabled': { type: 'boolean' },
  'scheduler.interval_minutes': { type: 'number', min: 1, max: 1440 },
  'scheduler.idle_only': { type: 'boolean' },
  'approval.mode': { type: 'string', oneOf: ['tiered', 'all', 'none'] },
  'approval.lowRiskAuto': { type: 'boolean' },
  'approval.mediumRequiresConfirm': { type: 'boolean' },
  'composer.dockEnabled': { type: 'boolean' },
  'nativeSkills.enabled': { type: 'boolean' },
  'skillAudit.nativeStaleDays': { type: 'number', min: 1, max: 3650 },
  'skillAudit.retireGraceDays': { type: 'number', min: 0, max: 3650 },
  'reminders.enabled': { type: 'boolean' },
  'reminders.staleAfterHours': { type: 'number', min: 1, max: 720 },
  'reminders.escalateAfterDays': { type: 'number', min: 1, max: 90 },
  'reminders.dockPollSeconds': { type: 'number', min: 15, max: 600 },
  'volatility.enabled': { type: 'boolean' },
  'volatility.shortDays': { type: 'number', min: 1, max: 3650 },
  'volatility.mediumDays': { type: 'number', min: 1, max: 3650 },
  'ledger.enabled': { type: 'boolean' },
  'ledger.compressToolOutputs': { type: 'boolean' },
  'sync.enabled': { type: 'boolean' },
  'sync.backend': { type: 'string', oneOf: ['none', 'dir', 'git'] },
  'security.threatScan': { type: 'boolean' },
};

function setPath(target, path, value) {
  const keys = path.split('.');
  let node = target;
  for (let index = 0; index < keys.length - 1; index += 1) {
    const key = keys[index];
    if (!node[key] || typeof node[key] !== 'object') node[key] = {};
    node = node[key];
  }
  node[keys[keys.length - 1]] = value;
}

/** Validate an incoming settings patch; returns null when nothing usable is left. */
export function sanitizeConfigPatch(values) {
  if (!values || typeof values !== 'object') return null;
  const patch = {};
  let accepted = 0;
  for (const [path, rule] of Object.entries(CONFIG_RULES)) {
    if (!Object.hasOwn(values, path)) continue;
    const raw = values[path];
    if (rule.type === 'boolean') {
      if (typeof raw !== 'boolean') continue;
      setPath(patch, path, raw);
      accepted += 1;
    } else if (rule.type === 'number') {
      const num = typeof raw === 'string' ? Number(raw.trim()) : Number(raw);
      if (!Number.isFinite(num)) continue;
      const clamped = Math.min(rule.max, Math.max(rule.min, Math.round(num)));
      setPath(patch, path, clamped);
      accepted += 1;
    } else if (rule.type === 'string') {
      const text = String(raw ?? '').trim();
      if (!text || text.length > rule.max) continue;
      // A masked secret coming back from the page means "unchanged": never
      // write the mask over the stored key.
      if (rule.secret && text.startsWith('••••')) continue;
      if (rule.oneOf && !rule.oneOf.includes(text)) continue;
      setPath(patch, path, text);
      accepted += 1;
    }
  }
  return accepted ? patch : null;
}

/** Secrets leave the host only as a mask: bullet prefix + last 4 chars. */
function maskSecret(value) {
  const text = String(value ?? '');
  return text ? `••••${text.slice(-4)}` : '';
}

/** Compact volatility summary for one memory row (null when untagged). */
function volatilitySummary(row, cfg, now) {
  const vol = readVolatility(row);
  if (!vol?.tier) return null;
  return {
    tier: vol.tier,
    days: tierDays(cfg, vol.tier),
    reviewAfter: vol.reviewAfter ?? null,
    due: vol.reviewAfter != null && Number(vol.reviewAfter) <= now,
    manual: Boolean(vol.manual),
  };
}

function flattenConfig(cfg) {
  const values = {};
  for (const [path, rule] of Object.entries(CONFIG_RULES)) {
    let node = cfg;
    for (const key of path.split('.')) {
      node = node && typeof node === 'object' ? node[key] : undefined;
    }
    if (node !== undefined) values[path] = rule.secret ? maskSecret(node) : node;
  }
  return values;
}

/**
 * One snapshot for the page. Read-only and cheap: counts plus capped lists, so
 * the page opens instantly even with a large store.
 */
export function panelState({ db, cfg, engine, clock = () => Date.now(), env = process.env, home = os.homedir() }) {
  const now = clock();
  const counts = db.get(
    `SELECT
       (SELECT COUNT(*) FROM memory) AS memories,
       (SELECT COUNT(*) FROM memory WHERE status = 'active') AS memories_active,
       (SELECT COUNT(*) FROM memory WHERE status = 'archived') AS memories_archived,
       (SELECT COUNT(*) FROM skill) AS skills,
       (SELECT COUNT(*) FROM skill WHERE status = 'active') AS skills_active,
       (SELECT COUNT(*) FROM proposal WHERE status = 'pending') AS pending,
       (SELECT COUNT(*) FROM audit) AS audit_rows,
       (SELECT COUNT(*) FROM project) AS projects`,
  );
  const scheduler = schedulerStatus(db, cfg, { now });
  const syncInfo = syncStatus(db, cfg);
  const openConflicts = db.get("SELECT COUNT(*) AS n FROM sync_conflict WHERE status = 'open'");
  const proposals = numberedQueue(db, { projectId: null, limit: 50 });
  const skillVersions = db.all('SELECT skill_id, version FROM skill_version ORDER BY version ASC');
  const versionsBySkill = new Map();
  for (const v of skillVersions) {
    const arr = versionsBySkill.get(v.skill_id) ?? [];
    arr.push(Number(v.version));
    versionsBySkill.set(v.skill_id, arr);
  }
  const skills = listSkills(db, null, { limit: 50 }).map((row) => ({
    name: row.name,
    description: row.description,
    version: row.current_version,
    versions: versionsBySkill.get(row.id) ?? [Number(row.current_version || 1)],
    pinned: Boolean(row.pinned),
    calls: Number(row.calls ?? 0),
    successes: Number(row.successes ?? 0),
    failures: Number(row.failures ?? 0),
    status: row.status,
    updatedAt: row.updated_at ?? null,
  }));
  const dataDir = engine?.dataDir ?? null;
  let nativeAudit = [];
  let quarantined = [];
  try {
    quarantined = dataDir ? listQuarantined({ dataDir }) : [];
  } catch {
    quarantined = [];
  }
  const nativeSkills =
    cfg.nativeSkills?.enabled === false
      ? []
      : scanNativeSkills({ env, home, cfg, now }).skills.map(nativeSkillSummary);
  if (cfg.nativeSkills?.enabled !== false) {
    try {
      nativeAudit = auditNativeSkills({ db, env, home, cfg, now, dataDir });
    } catch {
      nativeAudit = [];
    }
    const auditByName = new Map(nativeAudit.map((entry) => [entry.name, entry]));
    for (const summary of nativeSkills) {
      const entry = auditByName.get(summary.name);
      summary.score = entry?.score ?? null;
      summary.reasons = entry?.reasons ?? [];
      summary.recommendation = entry?.recommendation ?? null;
      summary.quarantined = false;
    }
    nativeAudit = nativeAudit.map((entry) => ({ ...entry, quarantined: false }));
  }
  const reminders =
    cfg.reminders?.enabled === false
      ? { total: 0, byKind: {}, oldestAgeMs: 0, overdueCount: 0, escalated: false, items: [] }
      : pendingDigest(db, {
          now,
          staleAfterHours: cfg.reminders?.staleAfterHours ?? 48,
          escalateAfterDays: cfg.reminders?.escalateAfterDays ?? 7,
        });
  const memories = db
    .all(
      `SELECT id, project_id, kind, title, body, tags, evidence, status, confidence, hits, heat, pinned, updated_at, meta_json
         FROM memory WHERE status IN ('active','stale')
        ORDER BY heat DESC, updated_at DESC LIMIT 50`,
    )
    .map((row) => ({
      id: row.id,
      projectId: row.project_id,
      kind: row.kind,
      title: row.title,
      body: String(row.body ?? '').slice(0, 800),
      tags: row.tags ?? '',
      evidence: row.evidence ?? null,
      status: row.status,
      confidence: Number(row.confidence),
      hits: Number(row.hits ?? 0),
      pinned: Boolean(row.pinned),
      updatedAt: row.updated_at ?? null,
      volatility: volatilitySummary(row, cfg, now),
    }));
  const recentAudit = db
    .all('SELECT id, at, actor, action, target_kind, target_id, project_id, decision, note FROM audit ORDER BY at DESC LIMIT 25')
    .map((row) => ({
      id: row.id,
      at: Number(row.at),
      actor: row.actor,
      action: row.action,
      targetKind: row.target_kind,
      targetId: row.target_id,
      projectId: row.project_id ?? null,
      decision: row.decision,
      note: row.note ?? null,
    }));
  const applied = db.get("SELECT COUNT(*) AS n FROM proposal WHERE status = 'applied'");
  return {
    ok: true,
    plugin: { name: 'dsh-evolve-ultimate', version: pluginVersion() },
    dataDir: engine?.dataDir ?? null,
    schemaVersion: db.get('SELECT v FROM schema_meta WHERE k = ?', 'schema_version')?.v ?? null,
    tokenizer: engine?.tokenizer ? { kind: engine.tokenizer.kind, reason: engine.tokenizer.reason } : null,
    counts: { ...counts, applied: Number(applied?.n ?? 0), openConflicts: Number(openConflicts?.n ?? 0) },
    ledger: ledgerSummary(db),
    trajectory: trajectoryStats(db),
    scheduler: {
      enabled: scheduler.enabled,
      paused: scheduler.paused,
      intervalMinutes: scheduler.intervalMinutes,
      idleOnly: scheduler.idleOnly,
      nightWindow: scheduler.nightWindow,
      inHeavyWindow: scheduler.inHeavyWindow,
      lastRun: scheduler.lastRun,
      nextRun: scheduler.nextRun,
      reason: scheduler.reason,
      tasksByStatus: scheduler.tasksByStatus,
      lastRuns: (scheduler.lastRuns ?? []).slice(0, 3),
    },
    sync: {
      enabled: cfg.sync.enabled,
      backend: cfg.sync.backend,
      conflictPolicy: cfg.sync.conflictPolicy,
      dir: engine?.syncDir ?? null,
      state: syncInfo.state ?? null,
      conflicts: syncInfo.conflicts ?? [],
    },
    proposals,
    skills,
    nativeSkills,
    nativeAudit,
    quarantined: quarantined.map((entry) => ({
      name: entry.name,
      dirName: entry.dirName,
      origin: entry.origin ?? null,
      originalPath: entry.originalPath,
      quarantinePath: entry.quarantinePath,
      quarantinedAt: entry.quarantinedAt,
      proposalId: entry.proposalId ?? null,
    })),
    reminders,
    memories,
    audit: recentAudit,
    config: flattenConfig(cfg),
    now,
  };
}

function resolveQueueIndex(db, index) {
  const rows = numberedQueue(db, { projectId: null, limit: 200 });
  return rows.find((row) => row.index === Number(index))?.id ?? null;
}

function resolveAppliedIndex(db, index) {
  const rows = db.all(
    "SELECT id FROM proposal WHERE status = 'applied' ORDER BY applied_at DESC, created_at DESC LIMIT 200",
  );
  return rows[Number(index) - 1]?.id ?? null;
}

/**
 * Execute one page action and return a fresh snapshot. `action` names the
 * operation; `id`/`index` select the target. Unknown actions and missing
 * targets answer with a readable error instead of throwing.
 */
export function runPanelAction({ db, cfg, engine, tokenizer, clock = () => Date.now(), env = process.env, home = os.homedir(), body }) {
  const input = body && typeof body === 'object' ? body : {};
  const action = String(input.action ?? '');
  const now = clock();
  const deps = {
    tokenizer,
    dataDir: engine?.dataDir ?? null,
    invalidate: () => {
      engine?.bumpWrite?.();
      engine?.invalidate?.();
    },
  };
  try {
    if (action === 'approve' || action === 'reject') {
      const id = input.id ?? (input.index != null ? resolveQueueIndex(db, input.index) : null);
      if (!id) return { ok: false, error: '没有找到这条提案（队列可能已变化，请刷新）' };
      const result =
        action === 'approve'
          ? approveProposal(db, cfg, id, { actor: 'user', note: 'settings page', now }, deps)
          : (rejectProposal(db, id, { actor: 'user', note: 'settings page', now }), null);
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }), applied: result?.applied ?? null };
    }
    if (action === 'rollback-proposal') {
      const id = input.id ?? (input.index != null ? resolveAppliedIndex(db, input.index) : null);
      if (!id) return { ok: false, error: '没有可撤销的已应用提案' };
      const result = rollbackProposal(db, cfg, id, { actor: 'user', now, tokenizer, dataDir: engine?.dataDir ?? null });
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }), rolledBack: result?.applied ?? null };
    }
    if (action === 'scheduler-pause') {
      engine.scheduler.pause();
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }) };
    }
    if (action === 'scheduler-resume') {
      engine.scheduler.resume();
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }) };
    }
    if (action === 'scheduler-run') {
      void engine.scheduler.run({ forced: true, isIdle: true, reason: 'panel' });
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }) };
    }
    if (action === 'archive-memory') {
      if (!input.id) return { ok: false, error: '缺少记忆 id' };
      setMemoryStatus(db, tokenizer, String(input.id), 'archived', { reason: 'settings page', now });
      engine?.bumpWrite?.();
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }) };
    }
    if (action === 'restore-memory') {
      if (!input.id) return { ok: false, error: '缺少记忆 id' };
      const restored = setMemoryStatus(db, tokenizer, String(input.id), 'active', { reason: 'settings page restore', now });
      if (!restored) return { ok: false, error: '记忆不存在或已被删除' };
      audit(db, { at: now, actor: 'user', action: 'memory.restored', targetKind: 'memory', targetId: restored.id, projectId: restored.project_id, decision: 'applied', note: 'settings page' });
      engine?.bumpWrite?.();
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }) };
    }
    if (action === 'pin-memory' || action === 'unpin-memory') {
      if (!input.id) return { ok: false, error: '缺少记忆 id' };
      const pinned = action === 'pin-memory';
      const updated = pinMemory(db, String(input.id), pinned, { now });
      if (!updated) return { ok: false, error: '记忆不存在或已被删除' };
      audit(db, { at: now, actor: 'user', action: pinned ? 'memory.pinned' : 'memory.unpinned', targetKind: 'memory', targetId: updated.id, projectId: updated.project_id, decision: 'applied', note: 'settings page' });
      engine?.bumpWrite?.();
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }) };
    }
    if (action === 'search-memories') {
      const q = String(input.query ?? '').trim();
      const kind = input.kind ? String(input.kind).trim() : '';
      const statusFilter = input.status === 'archived'
        ? ['archived']
        : input.status === 'all'
          ? ['active', 'stale', 'archived']
          : ['active', 'stale'];
      const placeholders = statusFilter.map(() => '?').join(',');
      const where = [`status IN (${placeholders})`];
      const params = [...statusFilter];
      if (kind) {
        where.push('kind = ?');
        params.push(kind);
      }
      if (q) {
        where.push('(title LIKE ? OR body LIKE ? OR tags LIKE ?)');
        const pat = `%${q}%`;
        params.push(pat, pat, pat);
      }
      const rows = db.all(
        `SELECT id, project_id, kind, title, body, tags, evidence, status, confidence, hits, heat, pinned, updated_at, meta_json
           FROM memory WHERE ${where.join(' AND ')}
          ORDER BY pinned DESC, heat DESC, updated_at DESC LIMIT 80`,
        ...params,
      );
      return {
        ok: true,
        memories: rows.map((row) => ({
          id: row.id,
          projectId: row.project_id,
          kind: row.kind,
          title: row.title,
          body: String(row.body ?? '').slice(0, 800),
          tags: row.tags ?? '',
          evidence: row.evidence ?? null,
          status: row.status,
          confidence: Number(row.confidence),
          hits: Number(row.hits ?? 0),
          pinned: Boolean(row.pinned),
          updatedAt: row.updated_at ?? null,
          volatility: volatilitySummary(row, cfg, now),
        })),
      };
    }
    if (action === 'set-memory-volatility') {
      if (!input.id) return { ok: false, error: '缺少记忆 id' };
      const tier = input.tier === 'off' ? null : input.tier;
      if (tier !== null && tier !== 'short' && tier !== 'medium') {
        return { ok: false, error: `未知易过期档位：${String(input.tier)}（可用 short / medium / off）` };
      }
      const updated = setMemoryVolatility(db, String(input.id), tier, { now, cfg });
      if (!updated) return { ok: false, error: '记忆不存在' };
      audit(db, { at: now, actor: 'user', action: 'memory.volatility-set', targetKind: 'memory', targetId: updated.id, projectId: updated.project_id, decision: 'applied', note: `tier=${tier ?? 'off'} (manual)`, meta: { tier } });
      engine?.bumpWrite?.();
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }) };
    }
    if (action === 'delete-skill') {
      const name = String(input.name ?? '');
      if (!name) return { ok: false, error: '缺少技能名' };
      const skill = getSkill(db, name);
      if (!skill) return { ok: false, error: '技能不存在' };
      if (skill.status !== 'active') return { ok: false, error: '技能已归档，不能重复删除' };
      if (skill.pinned && cfg.skills?.pinProtection !== false) {
        return { ok: false, error: '已固定技能受保护，请先取消固定' };
      }
      const created = createProposal(
        db,
        cfg,
        {
          kind: 'skill_delete',
          projectId: skill.project_id,
          origin: 'panel',
          confidence: 1,
          payload: { name: skill.name, reason: 'settings page: delete skill' },
          now,
        },
        deps,
      );
      if (!created.ok) {
        return { ok: false, error: `删除被拦截：${(created.reasons ?? []).map((hit) => hit.id ?? hit).join(', ') || '未知原因'}` };
      }
      if (created.path !== 'ask') {
        return { ok: false, error: '高风险删除未进入人工确认，已拒绝执行' };
      }
      const approved = approveProposal(
        db,
        cfg,
        created.proposal.id,
        { actor: 'user', note: 'settings page: delete skill', now },
        deps,
      );
      return {
        ok: true,
        state: panelState({ db, cfg, engine, clock, env, home }),
        proposalId: created.proposal.id,
        applied: approved?.applied ?? null,
      };
    }
    if (action === 'delete-memory') {
      if (cfg.security?.physicalDelete !== 'explicit') {
        return { ok: false, error: '物理删除未启用：需要 security.physicalDelete = explicit' };
      }
      if (!input.id) return { ok: false, error: '缺少记忆 id' };
      if (String(input.confirm ?? '').trim().toUpperCase() !== 'DELETE') {
        return { ok: false, error: '请输入 DELETE 以确认永久删除' };
      }
      const row = getMemory(db, String(input.id));
      if (!row) return { ok: false, error: '记忆不存在或已被删除' };
      const created = createProposal(
        db,
        cfg,
        {
          kind: 'physical_delete',
          projectId: row.project_id,
          origin: 'panel',
          confidence: 1,
          payload: { target: 'memory', id: row.id, reason: 'settings page: typed DELETE confirmation' },
          now,
        },
        deps,
      );
      if (!created.ok) {
        return { ok: false, error: `删除被拦截：${(created.reasons ?? []).map((hit) => hit.id ?? hit).join(', ') || '未知原因'}` };
      }
      if (created.path !== 'ask') {
        return { ok: false, error: '高风险删除未进入人工确认，已拒绝执行' };
      }
      const approved = approveProposal(
        db,
        cfg,
        created.proposal.id,
        { actor: 'user', note: 'settings page: typed DELETE confirmation', now },
        deps,
      );
      return {
        ok: true,
        state: panelState({ db, cfg, engine, clock, env, home }),
        purged: approved?.applied?.purged ?? null,
      };
    }
    if (action === 'purge-archived-memories') {
      if (cfg.security?.physicalDelete !== 'explicit') {
        return { ok: false, error: '物理删除未启用：需要 security.physicalDelete = explicit' };
      }
      if (String(input.confirm ?? '').trim().toUpperCase() !== 'DELETE') {
        return { ok: false, error: '请输入 DELETE 以确认清空全部已归档记忆' };
      }
      const archivedRows = db.all("SELECT id, project_id, title FROM memory WHERE status = 'archived' LIMIT 200");
      let purgedCount = 0;
      for (const row of archivedRows) {
        const created = createProposal(
          db,
          cfg,
          {
            kind: 'physical_delete',
            projectId: row.project_id,
            origin: 'panel',
            confidence: 1,
            payload: { target: 'memory', id: row.id, reason: 'settings page: purge archived memories' },
            now,
          },
          deps,
        );
        if (!created.ok || created.path !== 'ask') continue;
        approveProposal(
          db,
          cfg,
          created.proposal.id,
          { actor: 'user', note: 'settings page: purge archived memories', now },
          deps,
        );
        purgedCount += 1;
      }
      return {
        ok: true,
        state: panelState({ db, cfg, engine, clock, env, home }),
        purgedCount,
      };
    }
    if (action === 'import-native-skill') {
      if (cfg.nativeSkills?.enabled === false) {
        return { ok: false, error: 'DSH 技能发现已关闭' };
      }
      if (!input.name && !input.path) return { ok: false, error: '缺少要导入的技能' };
      const found = scanNativeSkills({ env, home, cfg, now }).skills.find(
        (item) => item.name === String(input.name ?? '') || item.sourcePath === String(input.path ?? ''),
      );
      if (!found) return { ok: false, error: '没有找到该 DSH 技能（可能已被移除）' };
      const existing = getSkill(db, found.name);
      const current = currentVersion(db, existing);
      if (current && sha1(String(current.content).trim()) === sha1(String(found.content).trim())) {
        return { ok: false, error: '本地内容与已导入版本一致，无需更新' };
      }
      const saved = saveSkill(db, cfg, {
        name: found.name,
        description: found.description || found.dirName,
        whenToUse: found.whenToUse || null,
        content: found.content,
        frontmatter: {
          name: found.name,
          version: found.version,
          origin: found.origin,
          sourcePath: found.sourcePath,
        },
        source: `dsh-native:${found.origin}:${found.sourcePath}`,
        actor: 'user',
        projectId: null,
        changeReason: `import DSH skill ${found.dirName}${found.version ? ` v${found.version}` : ''}`,
        now,
      });
      engine?.invalidate?.();
      return {
        ok: true,
        state: panelState({ db, cfg, engine, clock, env, home }),
        imported: { name: found.name, action: saved.action, version: saved.version },
      };
    }
    if (action === 'rollback-skill') {
      if (!input.name) return { ok: false, error: '缺少技能名' };
      const version = input.version != null ? Number(input.version) : undefined;
      const result = rollbackSkill(db, { name: String(input.name), version, actor: 'user', now });
      engine?.invalidate?.();
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }), rolledBack: result ?? null };
    }
    if (action === 'pin-skill' || action === 'unpin-skill') {
      if (!input.name) return { ok: false, error: '缺少技能名' };
      const pinned = action === 'pin-skill';
      const updated = pinSkill(db, String(input.name), pinned, { now });
      if (!updated) return { ok: false, error: '技能不存在' };
      audit(db, { at: now, actor: 'user', action: pinned ? 'skill.pinned' : 'skill.unpinned', targetKind: 'skill', targetId: updated.id, projectId: updated.project_id, decision: 'applied', note: 'settings page' });
      engine?.invalidate?.();
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }) };
    }
    if (action === 'get-skill') {
      if (!input.name) return { ok: false, error: '缺少技能名' };
      const skill = getSkill(db, String(input.name));
      if (!skill) return { ok: false, error: '技能不存在' };
      const versions = db.all(
        'SELECT version, created_at, created_by, change_reason FROM skill_version WHERE skill_id = ? ORDER BY version DESC',
        skill.id,
      );
      const targetVer = input.version != null ? Number(input.version) : Number(skill.current_version);
      const verRow = db.get(
        'SELECT version, content, created_at, created_by, change_reason FROM skill_version WHERE skill_id = ? AND version = ?',
        skill.id,
        targetVer,
      ) ?? currentVersion(db, skill);
      return {
        ok: true,
        skill: {
          name: skill.name,
          description: skill.description,
          whenToUse: skill.when_to_use ?? null,
          version: Number(skill.current_version),
          viewedVersion: Number(verRow?.version ?? skill.current_version),
          content: verRow?.content ?? '',
          pinned: Boolean(skill.pinned),
          status: skill.status,
          versions: versions.map((v) => ({
            version: Number(v.version),
            createdAt: Number(v.created_at),
            createdBy: v.created_by,
            changeReason: v.change_reason ?? '',
          })),
        },
      };
    }
    if (action === 'sync-push' || action === 'sync-pull') {
      const direction = action === 'sync-push' ? 'push' : 'pull';
      const summary = syncOnce({ db, cfg, tokenizer, dir: engine?.syncDir, now, direction });
      if (!summary.ok) return { ok: false, error: `同步失败：${summary.reason ?? summary.error ?? 'unknown'}` };
      if (direction === 'pull') {
        engine?.bumpWrite?.();
        engine?.invalidate?.();
      }
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }), syncResult: summary };
    }
    if (action === 'sync-rollback') {
      const summary = rollbackFromSnapshot({ db, tokenizer, dir: engine?.syncDir, now });
      if (!summary.ok) return { ok: false, error: `同步回滚失败：${summary.reason ?? 'unknown'}` };
      engine?.bumpWrite?.();
      engine?.invalidate?.();
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }), syncResult: summary };
    }
    if (action === 'resolve-conflict') {
      if (!input.id) return { ok: false, error: '缺少冲突 id' };
      const choice = String(input.choice ?? '');
      if (!['keep-local', 'keep-remote'].includes(choice)) {
        return { ok: false, error: 'choice 必须是 keep-local 或 keep-remote' };
      }
      const resolved = resolveConflict({ db, tokenizer, cfg, conflictId: String(input.id), choice, actor: 'user', now });
      if (!resolved.ok) return { ok: false, error: `解决冲突失败：${resolved.reason ?? 'unknown'}` };
      engine?.bumpWrite?.();
      engine?.invalidate?.();
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }), resolved };
    }
    if (action === 'retire-native-skill') {
      if (cfg.nativeSkills?.enabled === false) {
        return { ok: false, error: 'DSH 技能发现已关闭' };
      }
      if (!deps.dataDir) return { ok: false, error: '缺少 dataDir，无法确定隔离区位置' };
      if (!input.name && !input.path) return { ok: false, error: '缺少要退役的技能' };
      const found = scanNativeSkills({ env, home, cfg, now }).skills.find(
        (item) => item.name === String(input.name ?? '') || item.sourcePath === String(input.path ?? ''),
      );
      if (!found) return { ok: false, error: '没有找到该 DSH 技能（可能已被移除）' };
      const confirm = String(input.confirm ?? '');
      if (confirm !== found.dirName && confirm !== found.name) {
        return { ok: false, error: `高风险操作：请输入技能目录名 ${found.dirName} 以确认隔离退役` };
      }
      const created = createProposal(
        db,
        cfg,
        {
          kind: 'native_skill_retire',
          origin: 'panel',
          confidence: 1,
          payload: {
            name: found.name,
            dirName: found.dirName,
            origin: found.origin,
            sourcePath: found.sourcePath,
            reason: 'settings page: typed confirmation hard retire',
          },
          now,
        },
        deps,
      );
      if (!created.ok) {
        return { ok: false, error: `退役被拦截：${(created.reasons ?? []).map((hit) => hit.id ?? hit).join(', ') || '未知原因'}` };
      }
      if (created.path !== 'ask') {
        return { ok: false, error: '高风险退役未进入人工确认，已拒绝执行' };
      }
      const approved = approveProposal(
        db,
        cfg,
        created.proposal.id,
        { actor: 'user', note: 'settings page: typed confirmation hard retire', now },
        deps,
      );
      return {
        ok: true,
        state: panelState({ db, cfg, engine, clock, env, home }),
        retired: approved?.applied ?? null,
      };
    }
    if (action === 'restore-native-skill') {
      if (!deps.dataDir) return { ok: false, error: '缺少 dataDir，无法确定隔离区位置' };
      if (!input.name) return { ok: false, error: '缺少要恢复的技能名' };
      const restored = restoreNativeSkill({ dataDir: deps.dataDir, name: String(input.name), now });
      if (!restored.ok) {
        if (restored.conflict === 'resurrected-conflict') {
          return { ok: false, error: `resurrected-conflict：${restored.originalPath} 已被 DSH 重新放回，拒绝覆盖`, conflict: 'resurrected-conflict' };
        }
        return { ok: false, error: restored.error ?? '恢复失败' };
      }
      audit(db, { at: now, actor: 'user', action: 'native-skill.restored', targetKind: 'native-skill', targetId: restored.name, decision: 'applied', note: 'settings page' });
      engine?.invalidate?.();
      return { ok: true, state: panelState({ db, cfg, engine, clock, env, home }), restored };
    }
    if (action === 'run-skill-audit') {
      const updates = proposeSkillUpdates({ db, cfg, now }, {});
      const reviews = proposeSkillReviews({ db, cfg, now }, { skipSkills: new Set(updates.map((entry) => entry.skill)) });
      const nativeReviews = cfg.nativeSkills?.enabled === false
        ? []
        : proposeNativeSkillReviews({ db, cfg, now, env, home, dataDir: deps.dataDir });
      const nativeFindings = cfg.nativeSkills?.enabled === false
        ? []
        : auditNativeSkills({ db, env, home, cfg, now, dataDir: deps.dataDir });
      return {
        ok: true,
        state: panelState({ db, cfg, engine, clock, env, home }),
        auditRun: {
          reviews: reviews.length,
          updates: updates.length,
          nativeReviews: nativeReviews.length,
          nativeFindings: nativeFindings.filter((entry) => entry.reasons.length > 0).length,
        },
      };
    }
    return { ok: false, error: `未知操作：${action || '(空)'}` };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/**
 * Async entry for actions that do I/O. Only `aux-test` is async today; every
 * other action delegates to the synchronous `runPanelAction` unchanged. The
 * test runs against the saved config merged with any unsaved panel values
 * (`body.values`), so the user can verify an endpoint before saving it.
 */
export async function runPanelActionAsync({ db, cfg, engine, tokenizer, clock = () => Date.now(), env = process.env, home = os.homedir(), body }) {
  const input = body && typeof body === 'object' ? body : {};
  if (String(input.action ?? '') !== 'aux-test') {
    return runPanelAction({ db, cfg, engine, tokenizer, clock, env, home, body });
  }
  let testCfg = cfg;
  if (input.values && typeof input.values === 'object') {
    const patch = sanitizeConfigPatch(input.values);
    if (patch) testCfg = normalizeConfig(deepMergeConfig(cfg, patch));
  }
  const auxTest = await testAuxConnection({ cfg: testCfg, env });
  return {
    ok: auxTest.ok,
    auxTest,
    state: panelState({ db, cfg, engine, clock, env, home }),
    ...(auxTest.ok ? {} : { error: auxTest.error }),
  };
}

function deepMergeConfig(current, patch) {
  const base = current && typeof current === 'object' ? { ...current } : {};
  for (const [key, value] of Object.entries(patch)) {
    const existing = base[key];
    if (value && typeof value === 'object' && !Array.isArray(value) && existing && typeof existing === 'object') {
      base[key] = deepMergeConfig(existing, value);
    } else {
      base[key] = value;
    }
  }
  return base;
}

/**
 * Persist a settings patch through the profile's config editor. Editing an
 * ordinary field restarts the plugin, so the answer reports `restart: true`
 * and the page reloads its snapshot.
 */
export async function savePanelConfig({ ctx, service, values }) {
  const editor = service?.(ctx, 'configEditor') ?? null;
  if (!editor?.edit) return { ok: false, error: '这个 profile 里没有配置编辑器，无法保存（请写 cordis.patch.yml）' };
  let entry;
  try {
    entry = ctx?.fiber?.entry;
  } catch {
    entry = undefined;
  }
  if (!entry) return { ok: false, error: '拿不到当前插件行，无法保存配置' };
  const patch = sanitizeConfigPatch(values);
  if (!patch) return { ok: false, error: '没有可保存的设置项' };
  try {
    await editor.edit(entry, (current) => deepMergeConfig(current, patch));
    return { ok: true, restart: true };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/** Read a JSON request body; resolves null on an unparsable body. */
function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on?.('data', (chunk) => {
      raw += chunk;
    });
    req.on?.('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(null);
      }
    });
    req.on?.('error', () => resolve(null));
  });
}

function sendJson(res, status, payload) {
  try {
    res.statusCode = status;
    res.setHeader?.('content-type', 'application/json; charset=utf-8');
    res.setHeader?.('cache-control', 'no-store');
    res.end?.(JSON.stringify(payload));
  } catch {
    /* connection already gone */
  }
}

/**
 * Mount the three routes on the Host web server. The server can mount after
 * this plugin (bundle activation order), so wait on the service instead of
 * sampling `ctx.get` once.
 */
export function installPanelRoutes({ ctx, engine, service, log = () => {} }) {
  const attach = (scoped) => {
    const webServer = service?.(scoped ?? ctx, 'webServer');
    if (!webServer?.register) return;
    const { db, cfg, tokenizer } = engine;
    const mount = (path, handler) =>
      scoped.effect(() => webServer.register({ kind: 'exact', path, handler }));

    mount(ROUTES.state, async (req, res) => {
      if (req.method !== 'GET') {
        res.setHeader?.('Allow', 'GET');
        return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      }
      try {
        return sendJson(res, 200, panelState({ db, cfg, engine }));
      } catch (error) {
        log('warn', 'panel state failed', error);
        return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
      }
    });

    mount(ROUTES.action, async (req, res) => {
      if (req.method !== 'POST') {
        res.setHeader?.('Allow', 'POST');
        return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      }
      const body = await readJsonBody(req);
      if (!body) return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
      try {
        const result = await runPanelActionAsync({ db, cfg, engine, tokenizer, body });
        return sendJson(res, result.ok ? 200 : 400, result);
      } catch (error) {
        log('warn', 'panel action failed', error);
        return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
      }
    });

    mount(ROUTES.config, async (req, res) => {
      if (req.method !== 'POST') {
        res.setHeader?.('Allow', 'POST');
        return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      }
      const body = await readJsonBody(req);
      if (!body) return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
      const result = await savePanelConfig({ ctx, service, values: body.values ?? body });
      return sendJson(res, result.ok ? 200 : 400, result);
    });
  };

  const current = service?.(ctx, 'webServer');
  if (current?.register) {
    attach(ctx);
    return true;
  }
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['webServer'], attach);
    return true;
  }
  return false;
}
