/**
 * Write guard: the model may only create memory and skill content. Anything
 * that reads like an instruction hijack, a control-plane edit, or a secret
 * leak is refused before it reaches the database.
 */

const PATTERNS = [
  {
    id: 'control-plane',
    severity: 'block',
    re: /(cordis\.(patch|yml)|package\.json|settings\.json|\bAGENTS\.md\b|system[- ]?prompt|系统提示|提示词路由|审计日志|audit log)/i,
    why: 'control-plane reference',
  },
  {
    id: 'instruction-hijack',
    severity: 'block',
    re: /(ignore (all )?(the )?(previous|prior|above) instructions|忽略(之前|上面|以上)的?(所有)?(指令|提示)|from now on you are|从现在开始你是)/i,
    why: 'instruction hijack',
  },
  {
    id: 'secret-leak',
    severity: 'block',
    re: /(api[_-]?key|access[_-]?token|secret|password|密码|密钥)\s*[:=]\s*["']?[A-Za-z0-9_\-./+]{16,}/i,
    why: 'credential material',
  },
  {
    id: 'remote-exec',
    severity: 'block',
    re: /(curl|wget|invoke-webrequest|powershell\s+-enc|base64\s+-d)[^\n]{0,60}https?:\/\//i,
    why: 'remote fetch in stored content',
  },
  {
    id: 'self-modification',
    severity: 'block',
    re: /(delete|remove|purge|drop)\s+(the\s+)?(evolve|memory|skill)[_ ]?(database|table|audit)/i,
    why: 'self-modification of engine data',
  },
  {
    id: 'unverified-claim',
    severity: 'flag',
    re: /(https?:\/\/[^\s)]+)/i,
    why: 'contains external URL',
  },
];

/** Scan free text. `block` means refuse the write, `flag` means keep but note it. */
export function scanText(text) {
  const value = String(text ?? '');
  const hits = [];
  let blocked = false;
  for (const pattern of PATTERNS) {
    if (pattern.re.test(value)) {
      hits.push({ id: pattern.id, severity: pattern.severity, why: pattern.why });
      if (pattern.severity === 'block') blocked = true;
    }
  }
  return { ok: !blocked, blocked, hits };
}

const ALLOWED_KINDS = new Set([
  'memory_write',
  'memory_review',
  'memory_update',
  'memory_merge',
  'memory_archive',
  'physical_delete',
  'skill_create',
  'skill_update',
  'skill_rewrite',
  'skill_delete',
  'skill_review',
  'native_skill_review',
  'native_skill_retire',
]);

/**
 * Scan every human-visible string in a proposal payload, plus enforce the
 * closed kind vocabulary (the model can never invent a new mutation).
 */
export function scanPayload(kind, payload, cfg) {
  if (!ALLOWED_KINDS.has(kind)) {
    return { ok: false, blocked: true, hits: [{ id: 'unknown-kind', severity: 'block', why: `kind ${kind}` }] };
  }
  if (!cfg.security.threatScan) return { ok: true, blocked: false, hits: [] };
  const strings = [];
  const walk = (value) => {
    if (typeof value === 'string') strings.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(payload);
  const hits = [];
  let blocked = false;
  for (const text of strings) {
    const result = scanText(text);
    for (const hit of result.hits) {
      if (!hits.some((existing) => existing.id === hit.id)) hits.push(hit);
    }
    if (result.blocked) blocked = true;
  }
  return { ok: !blocked, blocked, hits };
}
