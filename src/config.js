/**
 * Configuration: code-level defaults plus a tolerant deep merge.
 *
 * The plugin deliberately does not export a schemastery `Config`: a schema
 * mismatch at activation disables the whole plugin, and every key here is
 * already validated by `normalize()` before use. Users change these keys in
 * `cordis.patch.yml`, which survives upgrades.
 */

export const AGNES_API_BASE = 'https://apihub.agnes-ai.com/v1';
export const AGNES_MODEL = 'agnes-3.0-flash';
// China-hosted Agnes endpoint, kept as a documented alternative (not the default).
export const AGNES_API_BASE_CN = 'https://api.agnes-ai.cn/v1';

export const DEFAULT_CONFIG = {
  enabled: true,
  dataDir: '',
  logLevel: 'info',
  project: { mode: 'auto', followSubagents: true },
  recall: {
    enabled: true,
    bm25Pool: 40,
    bigramPool: 40,
    fusion: 'rrf',
    rrfK: 60,
    bm25Weights: { title: 3, body: 1, tags: 2 },
    minScore: 0.15,
    tokenizer: 'jieba',
    vector: { enabled: false },
  },
  inject: {
    budgetChars: 3000,
    hardCapChars: 6000,
    maxItems: 8,
    tiers: [
      { at: 0.7, keep: 0.6 },
      { at: 0.9, keep: 0.35 },
      { at: 1, keep: 0.15 },
    ],
    stablePrefix: true,
  },
  auxModel: {
    enabled: 'auto',
    // Three mutually exclusive modes (v2.1.0):
    //   'agnes'  — OpenAI-compatible direct call to Agnes (recommended):
    //              apiBase/model are preset, the user only fills the API key.
    //   'host'   — the DSH host's current main model; provider/model are
    //              omitted from the request so the host picks its default.
    //   'custom' — a user-supplied OpenAI-compatible endpoint; all fields
    //              are blank unless the user fills them.
    mode: 'agnes',
    provider: 'agnes',
    model: AGNES_MODEL,
    // 'openai' calls an OpenAI-compatible endpoint directly (see
    // src/aux-openai.js). Direct mode is the plugin's only outbound HTTP
    // path; 'host' routes aux calls through the Harness-provided stream.
    transport: 'openai',
    apiBase: AGNES_API_BASE,
    apiKey: '',
    apiKeyEnv: '',
    fallback: 'deterministic',
    maxCandidates: 60,
    maxInputChars: 60000,
    temperature: 0.2,
    timeoutMs: 25000,
    rpm: 10,
    burst: 3,
    retry: { max: 2, baseMs: 800, jitter: 0.3 },
    onRateLimited: 'rrf',
  },
  memory: {
    softDeleteOnly: true,
    decayHalfLifeDays: 45,
    staleAfterDays: 30,
    archiveAfterDays: 90,
    mergeSimilarity: 0.86,
    conflictPolicy: 'mark',
    maxBodyChars: 8000,
  },
  // Volatile memories (versions, prices, "best X" claims…) get an expiry
  // tag at write time and a human review proposal when the tag lapses.
  volatility: {
    enabled: true,
    shortDays: 30,
    mediumDays: 90,
  },
  skills: {
    enabled: true,
    providerName: 'evolve-ultimate',
    materialize: false,
    pinProtection: true,
    maxActive: 200,
    maxContentChars: 60000,
    autoCreate: { minRepeat: 3, minConfidence: 0.6, requireApproval: true },
  },
  // Discovery of skills installed by DSH itself. Scanning is read-only and
  // nothing is fetched or executed; the only write path is the high-risk
  // native_skill_retire proposal, which quarantines a skill directory.
  nativeSkills: {
    enabled: true,
    paths: [],
  },
  // Unified skill audit thresholds (self-deposited + DSH native skills).
  skillAudit: {
    nativeStaleDays: 180,
    retireGraceDays: 30,
  },
  // Pending-approval digest that powers the conversation dock inbox.
  reminders: {
    enabled: true,
    staleAfterHours: 48,
    escalateAfterDays: 7,
    dockPollSeconds: 60,
  },
  reflect: {
    enabled: true,
    everyNTurns: 8,
    onSessionEnd: true,
    minConfidence: 0.55,
    maxTraceChars: 80000,
    evidenceRequired: true,
  },
  patrol: {
    enabled: true,
    idleMinutes: 20,
    quietHours: [2, 6],
    maxActions: 30,
    budgetTokens: 20000,
    dedupe: true,
    linkGraph: true,
    skillAudit: true,
  },
  scheduler: {
    enabled: true,
    interval_minutes: 45,
    idle_only: false,
    night_window: [2, 6],
    max_concurrency: 1,
    misfire_grace_minutes: 10,
  },
  ledger: {
    enabled: true,
    compressToolOutputs: false,
    compressOverChars: 4000,
    keepHead: 1200,
    keepTail: 600,
    retentionDays: 90,
  },
  approval: {
    mode: 'tiered',
    lowRiskAuto: false,
    mediumRequiresConfirm: true,
    highRisk: 'always-ask',
    numericHotkeys: true,
    conflictWarnings: [],
  },
  composer: {
    dockEnabled: true,
  },
  security: {
    threatScan: true,
    maxWritesPerTurn: 20,
    controlPlane: 'read-only',
    physicalDelete: 'explicit',
  },
  sync: {
    enabled: false,
    backend: 'none',
    path: '',
    url: '',
    intervalMinutes: 60,
    conflictPolicy: 'version-first',
    snapshotKeep: 10,
  },
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Recursive merge: arrays and scalars replace, plain objects merge. */
export function mergeConfig(base, override) {
  if (!isPlainObject(override)) return structuredCloneSafe(base);
  const out = structuredCloneSafe(base);
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = mergeConfig(out[key], value);
    else out[key] = structuredCloneSafe(value);
  }
  return out;
}

function structuredCloneSafe(value) {
  if (Array.isArray(value)) return value.map(structuredCloneSafe);
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = structuredCloneSafe(v);
    return out;
  }
  return value;
}

const clampPositive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

// Strict boolean coercion: only boolean/0|1/"true|false"/"yes|no"/"on|off", else fallback.
const toBoolStrict = (value, fallback) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 0 ? false : value === 1 ? true : Boolean(fallback);
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
    if (s === 'false' || s === '0' || s === 'no' || s === 'off' || s === '') return false;
  }
  return Boolean(fallback);
};

/** Merge + coerce the values the engine depends on being sane. */
export function normalizeConfig(raw = {}) {
  const source = raw && typeof raw === 'object' ? { ...raw } : {};
  // `auxModel: agnes/agnes-3.0-flash` is accepted as a shorthand for the pair.
  if (typeof source.auxModel === 'string') {
    const [provider, ...rest] = source.auxModel.split('/');
    const model = rest.join('/');
    source.auxModel = model ? { provider: provider.trim(), model: model.trim() } : { model: provider.trim() };
  }
  // Flat aux keys spelled out in the design note.
  if (source.auxRateLimitRpm !== undefined) {
    source.auxModel = { ...(typeof source.auxModel === 'object' ? source.auxModel : {}), rpm: source.auxRateLimitRpm };
  }
  if (source.auxFallback !== undefined) {
    source.auxModel = { ...(typeof source.auxModel === 'object' ? source.auxModel : {}), fallback: source.auxFallback };
  }
  const cfg = mergeConfig(DEFAULT_CONFIG, source ?? {});
  // --- auxModel.mode migration (v2.1.0) ---------------------------------
  // An explicit mode wins. Otherwise infer from what the user actually
  // wrote (raw input, not merged defaults, so the new agnes default does
  // not swallow an explicit `transport: 'openai'` custom setup):
  //   transport=openai            -> custom
  //   transport=host + provider=agnes (or nothing specified) -> agnes
  //   transport=host + other provider -> host
  //   an invalid mode value falls through to the same inference.
  const rawAux = isPlainObject(source.auxModel) ? source.auxModel : {};
  const explicitMode = typeof rawAux.mode === 'string' ? rawAux.mode.trim() : '';
  const rawTransport = typeof rawAux.transport === 'string' ? rawAux.transport.trim() : '';
  const rawProvider = typeof rawAux.provider === 'string' ? rawAux.provider.trim() : '';
  let auxMode;
  if (explicitMode === 'agnes' || explicitMode === 'host' || explicitMode === 'custom') {
    auxMode = explicitMode;
  } else if (rawTransport === 'openai') {
    auxMode = 'custom';
  } else if (rawProvider && rawProvider !== 'agnes') {
    auxMode = 'host';
  } else {
    auxMode = 'agnes';
  }
  cfg.auxModel.mode = auxMode;
  if (auxMode === 'agnes') {
    cfg.auxModel.transport = 'openai';
    cfg.auxModel.provider = 'agnes';
    cfg.auxModel.model = AGNES_MODEL;
    // A user-supplied apiBase/apiKey is always kept; only fill the default
    // address when nothing was given.
    if (!String(cfg.auxModel.apiBase ?? '').trim()) cfg.auxModel.apiBase = AGNES_API_BASE;
  } else if (auxMode === 'host') {
    cfg.auxModel.transport = 'host';
    // Host mode uses the host's current main model: provider/model are
    // omitted from aux requests (see src/rerank.js auxRequestIdentity).
    cfg.auxModel.provider = '';
    cfg.auxModel.model = '';
  } else {
    cfg.auxModel.transport = 'openai';
    // Custom mode never pre-fills anything: blank out the agnes preset
    // values the merge pulled in for fields the user did not supply.
    if (rawAux.apiBase === undefined) cfg.auxModel.apiBase = '';
    if (rawAux.model === undefined) cfg.auxModel.model = '';
    if (rawAux.provider === undefined) cfg.auxModel.provider = '';
  }
  // Scheduler keys are documented in snake_case (as configured in the patch);
  // camelCase aliases are accepted so either spelling works.
  const schedulerAliases = {
    intervalMinutes: 'interval_minutes',
    idleOnly: 'idle_only',
    nightWindow: 'night_window',
    maxConcurrency: 'max_concurrency',
    misfireGraceMinutes: 'misfire_grace_minutes',
  };
  for (const [alias, canonical] of Object.entries(schedulerAliases)) {
    if (raw?.scheduler?.[alias] !== undefined && raw?.scheduler?.[canonical] === undefined) {
      cfg.scheduler[canonical] = raw.scheduler[alias];
    }
  }
  cfg.scheduler.interval_minutes = Math.max(5, Math.trunc(clampPositive(cfg.scheduler.interval_minutes, 45)));
  cfg.scheduler.max_concurrency = Math.min(4, Math.trunc(clampPositive(cfg.scheduler.max_concurrency, 1)));
  cfg.scheduler.misfire_grace_minutes = Math.max(0, Math.trunc(Number(cfg.scheduler.misfire_grace_minutes) || 0));
  if (!Array.isArray(cfg.scheduler.night_window) || cfg.scheduler.night_window.length !== 2) {
    cfg.scheduler.night_window = [2, 6];
  }
  cfg.recall.bm25Pool = Math.trunc(clampPositive(cfg.recall.bm25Pool, 40));
  cfg.recall.bigramPool = Math.trunc(clampPositive(cfg.recall.bigramPool, 40));
  cfg.recall.rrfK = clampPositive(cfg.recall.rrfK, 60);
  cfg.inject.budgetChars = Math.trunc(clampPositive(cfg.inject.budgetChars, 3000));
  cfg.inject.hardCapChars = Math.trunc(clampPositive(cfg.inject.hardCapChars, 6000));
  if (cfg.inject.hardCapChars < cfg.inject.budgetChars) cfg.inject.hardCapChars = cfg.inject.budgetChars;
  cfg.inject.maxItems = Math.trunc(clampPositive(cfg.inject.maxItems, 8));
  cfg.auxModel.maxCandidates = Math.min(120, Math.trunc(clampPositive(cfg.auxModel.maxCandidates, 60)));
  cfg.auxModel.rpm = Math.max(1, Math.trunc(clampPositive(cfg.auxModel.rpm, 10)));
  cfg.auxModel.transport = cfg.auxModel.transport === 'openai' ? 'openai' : 'host';
  cfg.auxModel.apiBase = String(cfg.auxModel.apiBase ?? '').trim().replace(/\/+$/, '');
  cfg.auxModel.apiKey = String(cfg.auxModel.apiKey ?? '').trim();
  cfg.auxModel.apiKeyEnv = String(cfg.auxModel.apiKeyEnv ?? '').trim();
  // The only supported fallback is deterministic ordering: no second free model.
  cfg.auxModel.fallback = 'deterministic';
  // --- approval ----------------------------------------------------------
  const approvalDefaults = structuredCloneSafe(DEFAULT_CONFIG.approval);
  const approvalWarnings = [];
  if (!isPlainObject(cfg.approval)) {
    cfg.approval = { ...approvalDefaults };
    approvalWarnings.push('approval_not_object_fallback_default');
  }
  const rawApprovalMode = String(cfg.approval.mode ?? '').trim().toLowerCase();
  const approvalModes = ['tiered', 'all', 'none'];
  if (!approvalModes.includes(rawApprovalMode)) {
    approvalWarnings.push(`approval_mode_invalid_fallback_tiered:${rawApprovalMode}`);
    cfg.approval.mode = 'tiered';
  } else {
    cfg.approval.mode = rawApprovalMode;
  }
  cfg.approval.lowRiskAuto = toBoolStrict(cfg.approval.lowRiskAuto, approvalDefaults.lowRiskAuto);
  cfg.approval.mediumRequiresConfirm = toBoolStrict(cfg.approval.mediumRequiresConfirm, approvalDefaults.mediumRequiresConfirm);
  if (cfg.approval.mode === 'none' && cfg.approval.mediumRequiresConfirm) {
    approvalWarnings.push('approval_mode_none_medium_requires_confirm_conflict');
  }
  cfg.approval.conflictWarnings = approvalWarnings;
  if (!isPlainObject(cfg.skillAudit)) cfg.skillAudit = { nativeStaleDays: 180, retireGraceDays: 30 };
  cfg.skillAudit.nativeStaleDays = Math.max(1, Math.trunc(clampPositive(cfg.skillAudit.nativeStaleDays, 180)));
  cfg.skillAudit.retireGraceDays = Math.max(0, Math.trunc(Number(cfg.skillAudit.retireGraceDays) || 0));
  if (!isPlainObject(cfg.reminders)) cfg.reminders = { enabled: true, staleAfterHours: 48, escalateAfterDays: 7, dockPollSeconds: 60 };
  cfg.reminders.enabled = cfg.reminders.enabled !== false;
  cfg.reminders.staleAfterHours = Math.max(1, Math.trunc(clampPositive(cfg.reminders.staleAfterHours, 48)));
  cfg.reminders.escalateAfterDays = Math.max(1, Math.trunc(clampPositive(cfg.reminders.escalateAfterDays, 7)));
  cfg.reminders.dockPollSeconds = Math.min(600, Math.max(15, Math.trunc(clampPositive(cfg.reminders.dockPollSeconds, 60))));
  if (!isPlainObject(cfg.volatility)) cfg.volatility = { enabled: true, shortDays: 30, mediumDays: 90 };
  cfg.volatility.enabled = cfg.volatility.enabled !== false;
  cfg.volatility.shortDays = Math.max(1, Math.trunc(clampPositive(cfg.volatility.shortDays, 30)));
  cfg.volatility.mediumDays = Math.max(1, Math.trunc(clampPositive(cfg.volatility.mediumDays, 90)));
  cfg.memory.maxBodyChars = Math.min(8000, Math.trunc(clampPositive(cfg.memory.maxBodyChars, 8000)));
  cfg.ledger.compressOverChars = Math.trunc(clampPositive(cfg.ledger.compressOverChars, 4000));
  if (!Array.isArray(cfg.inject.tiers) || cfg.inject.tiers.length === 0) {
    cfg.inject.tiers = structuredCloneSafe(DEFAULT_CONFIG.inject.tiers);
  }
  if (cfg.auxModel.enabled === 'auto') {
    // Host mode has no model of its own: 'auto' means on whenever the host
    // stream exists (availability is decided in index.js). Agnes mode always
    // has its preset model; custom mode needs a model configured.
    cfg.auxModel.enabled = cfg.auxModel.mode === 'host' ? true : Boolean(cfg.auxModel.model);
  }
  return cfg;
}

/** Resolve `${ENV}`/`%ENV%`-style variables plus `~` in dataDir. */
export function resolveDataDir(configured, env = process.env, home = '') {
  const raw = configured && configured.trim() ? configured.trim() : '';
  const substituted = raw.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (match, name) => env[name] ?? match);
  const base = substituted
    ? substituted
    : `${env.DSH_PROFILE_DIR ?? home}/.dsh-evolve-ultimate`;
  return base.replace(/^~(?=$|[\\/])/, home);
}
