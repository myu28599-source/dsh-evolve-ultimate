/**
 * Efficacy test: does dsh-evolve-ultimate actually work?
 *
 * Everything runs through the plugin's real engine paths (the same functions
 * the model-facing tools call), on an in-memory DB. No test stubs for the
 * retrieval/injection/proposal layers. A separate block copies the REAL
 * production DB read-only and checks what it has been doing in actual use.
 *
 * Usage: node spike/efficacy-test.mjs <pluginRoot> <outputJson> [realDbDir]
 *
 * Portable: the production-DB check defaults to the current user's home
 * directory, no machine-specific paths are hard-coded.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [pluginRoot, outputJson, realDbDirArg] = process.argv.slice(2);
if (!pluginRoot || !outputJson) {
  console.error('usage: node efficacy-test.mjs <pluginRoot> <outputJson> [realDbDir]');
  process.exit(2);
}

let seq = 0;
const load = async (rel) => import(pathToFileURL(path.join(pluginRoot, rel)).href + `?eff=${seq++}`);

const { createEngine } = await load('index.js');
const { recall } = await load('src/recall.js');
const { buildInjection } = await load('src/inject.js');
const { ensureProject, remember, listMemories, getMemory } = await load('src/memory.js');
const { bumpSignal } = await load('src/signals.js');
const { noteTurn, reflectSession } = await load('src/reflect.js');
const { createProposal, approveProposal, rejectProposal, rollbackProposal } = await load('src/proposal.js');
const { listSkills } = await load('src/skills.js');

const ROOT = 'C:\\work\\efficacy-alpha';
const ROOT_B = 'C:\\work\\efficacy-beta';
const ROOT_C = 'C:\\work\\efficacy-gamma';
let now = 1_700_000_000_000;
const clock = () => now;
const tick = (ms = 60_000) => {
  now += ms;
  return now;
};

const engine = createEngine(
  {
    recall: { enabled: true, tokenizer: 'bigram' },
    inject: { budgetChars: 1200, hardCapChars: 2400 },
    approval: { mode: 'tiered', lowRiskAuto: true },
    ledger: { enabled: true, compressToolOutputs: false },
    sync: { enabled: false, backend: 'none' },
  },
  {
    dbFile: ':memory:',
    resolveCwd: () => ROOT,
    clock,
    loadJieba: async () => {
      throw new Error('jieba disabled: exercise the bigram channel');
    },
    env: {},
    home: 'C:\\home',
  },
);
const { db, cfg, tokenizer } = engine;

/* ------------------------------------------------------------------ */
/* 1. Seed a realistic corpus through the real write path              */
/* ------------------------------------------------------------------ */

const seeds = [
  [ROOT, 'pitfall', 'junction 副本不传播新建文件', 'pnpm file: 依赖物化出的 node_modules 目录是硬链接副本：已有文件的编辑会传播，但源目录新建的文件不会出现；宿主从副本加载，缺文件会导致 bundle fiber 失败和路由 404。'],
  [ROOT, 'pitfall', 'pnpm allowBuilds 占位值触发 ERR_PNPM_IGNORED_BUILDS', 'pnpm-workspace.yaml 的 allowBuilds 留占位值时，任何 pnpm add 都会报 ERR_PNPM_IGNORED_BUILDS；要列真实包名或删掉该键。'],
  [ROOT, 'pitfall', 'cordis.patch.yml 裸 - id 不会挂载', 'patch 里裸写 - id: 只是 override，不会挂载服务；必须用 - insert: 且注意两级缩进。'],
  [ROOT, 'pitfall', 'CLI plugin add 不写 bundles', 'dsh plugin --profile desktop add 装包后要手动把包名补进 profile bundles，否则 client 不进 boot manifest。'],
  [ROOT, 'pitfall', '验证落盘不要信 ls', 'broker 文件系统会让 ls/Read/existsSync 读到幻影条目；验证真实落盘要用原生 PowerShell 或 cmd dir。'],
  [ROOT, 'pitfall', 'hvigorw 构建报 spawn java ENOENT', 'PATH 必须包含 jbr\\bin，只设 JAVA_HOME 不够；PackageHap 阶段直接 spawn java。'],
  [ROOT, 'pitfall', '模拟器镜像默认写死 C 盘', 'deviceManager.xml 的 imageDeployPath 官方只能 GUI 改；手改会被 IDE 回写，稳解是建 Junction。'],
  [ROOT, 'pitfall', '计划任务启动带空格路径被拆参数', 'schtasks /TR 的路径含空格会被拆成 E:\\DeepSeek + 剩余；用 New-ScheduledTaskAction -Execute 才不会拆。'],
  [ROOT, 'pitfall', 'GitHub 443 瞬断重试即可', 'push 偶发 443 连接中断，重试一次通常成功，不要急着改网络配置。'],
  [ROOT, 'pitfall', 'SQLite 并发写必须走 tx', 'WAL 模式下多写方会交错；所有写语句要包在 tx() 里保证原子提交。'],
  [ROOT_B, 'pitfall', '生图前先起 8188 服务', 'ComfyUI 便携版要先跑 8188 端口的服务，脚本才能提交工作流。'],
  [ROOT_B, 'pitfall', '8G 显存跑 SDXL 要开低显存模式', 'RTX 4060 Laptop 8GB 直接跑 SDXL 会 OOM，需要 lowvram 参数并把分辨率降到 1024 以下。'],
  [ROOT_B, 'decision', '采样器选 euler ancestral 25 步', '出人像用 euler_ancestral + 25 步 + CFG 7 是稳定基线，细节再多就糊。'],
  [ROOT_B, 'decision', 'ControlNet 权重 0.8 平衡结构', '权重高于 1 会锁死构图，低于 0.6 结构跑偏；0.8 是默认起点。'],
  [ROOT_B, 'fact', '提示词与产出属隐私不写日志', '生成提示词不进任何日志或交付文档；交付只报技术结果。'],
  [ROOT_C, 'pitfall', 'React setState 闭包拿到旧值', 'useEffect 依赖缺失时 setState 读到旧闭包；用函数式更新 setState(prev => ...) 绕开。'],
  [ROOT_C, 'pitfall', 'grid 自适应列宽用 auto-fit minmax', '固定列数不换行；repeat(auto-fit, minmax(100px, 1fr)) 才能按容器宽度自动换行。'],
  [ROOT_C, 'pitfall', '跨域请求带 cookie 要 credentials', 'fetch 默认 same-origin；跨域带 cookie 必须 credentials: include 且后端允许对应 origin。'],
  [ROOT_C, 'pitfall', 'WebSocket 重连要指数退避', '立即重连会造成重连风暴；用 1s 起步、每次 ×2、上限 30s 并加抖动。'],
  [ROOT_C, 'decision', '时间处理统一 dayjs utc 插件', '项目时区统一用 dayjs + utc + timezone 插件，禁止混用 Date 原生方法。'],
];

for (let i = 0; i < 16; i += 1) {
  seeds.push([
    [ROOT, ROOT_B, ROOT_C][i % 3],
    ['fact', 'decision', 'pitfall'][i % 3],
    `常规记录 ${i + 1}：构建缓存与依赖`,
    `第 ${i + 1} 条常规记录：依赖安装顺序、构建缓存位置、临时目录清理周期等背景信息，用于填充语料库的噪声记忆。`,
  ]);
}

for (const [root, kind, title, body] of seeds) {
  remember(db, tokenizer, cfg, { projectId: ensureProject(db, root, { now: tick() }).id, kind, title, body, now: tick() });
}
// Pin one memory: pinned rows must survive budget pressure.
const pinTarget = db.get("SELECT id FROM memory WHERE title LIKE 'junction 副本%'");
db.run('UPDATE memory SET pinned = 1 WHERE id = ?', pinTarget.id);

const corpusCount = db.get('SELECT COUNT(*) AS n FROM memory').n;

/* ------------------------------------------------------------------ */
/* 2. Retrieval benchmark: real recall vs naive substring              */
/* ------------------------------------------------------------------ */

const queries = [
  ['node_modules 目录里新建的文件宿主为什么看不到', 'junction 副本不传播新建文件', ROOT],
  ['pnpm 安装时报 IGNORED_BUILDS 怎么解决', 'pnpm allowBuilds 占位值', ROOT],
  ['patch 里只写一个 id 没有挂载服务', 'cordis.patch.yml 裸 - id', ROOT],
  ['打包 HAP 阶段提示找不到 java', 'hvigorw 构建报 spawn java ENOENT', ROOT],
  ['想把模拟器镜像挪到别的盘', '模拟器镜像默认写死 C 盘', ROOT],
  ['计划任务启动程序失败路径带空格', '计划任务启动带空格路径被拆参数', ROOT],
  ['出图之前要先启动什么服务', '生图前先起 8188 服务', ROOT_B],
  ['显存不够跑 SDXL 直接崩了', '8G 显存跑 SDXL 要开低显存模式', ROOT_B],
  ['组件里读到的状态总是上一次的', 'React setState 闭包拿到旧值', ROOT_C],
  ['列表想按容器宽度自动换行列', 'grid 自适应列宽用 auto-fit minmax', ROOT_C],
  ['跨域接口登录态丢了', '跨域请求带 cookie 要 credentials', ROOT_C],
  ['socket 断线后重连把服务打挂了', 'WebSocket 重连要指数退避', ROOT_C],
];

function naiveTop3(query, projectId) {
  const needle = query.toLowerCase();
  const rows = listMemories(db, projectId, { limit: 500 });
  const hits = rows.filter((row) => `${row.title}${row.body}`.toLowerCase().includes(needle));
  return hits.slice(0, 3).map((row) => row.id);
}

const projectIdOf = (root) => db.get('SELECT id FROM project WHERE root = ?', root).id;

const retrieval = { queries: [], top1: 0, top3: 0, naiveTop3: 0 };
for (const [query, expectedTitle, root] of queries) {
  const projectId = projectIdOf(root);
  const expected = db.get('SELECT id FROM memory WHERE title LIKE ?', `%${expectedTitle}%`).id;
  const result = recall(db, tokenizer, cfg, { projectId, query, limit: 8, now: clock() });
  const ids = result.candidates.map((c) => c.id);
  const rank = ids.indexOf(expected) + 1;
  const naive = naiveTop3(query, projectId);
  retrieval.queries.push({
    query,
    expectedTitle,
    rank: rank || null,
    hitTop1: rank === 1,
    hitTop3: rank >= 1 && rank <= 3,
    naiveHitTop3: naive.includes(expected),
    channels: result.candidates[0]?.channels ?? null,
  });
  if (rank === 1) retrieval.top1 += 1;
  if (rank >= 1 && rank <= 3) retrieval.top3 += 1;
  if (naive.includes(expected)) retrieval.naiveTop3 += 1;
}
retrieval.total = queries.length;
retrieval.top1Rate = retrieval.top1 / queries.length;
retrieval.top3Rate = retrieval.top3 / queries.length;
retrieval.naiveTop3Rate = retrieval.naiveTop3 / queries.length;

/* ------------------------------------------------------------------ */
/* 3. Injection: does the memory really reach the prompt, in budget?   */
/* ------------------------------------------------------------------ */

const injQuery = buildInjection(db, tokenizer, cfg, { projectId: projectIdOf(ROOT), query: 'pnpm 安装失败排查', now: clock() });
const injCold = buildInjection(db, tokenizer, cfg, { projectId: projectIdOf(ROOT_B), query: '', now: clock() });
injection: {
  var injectionChecks = {
    queryTextNonEmpty: injQuery.text.length > 0,
    queryWithinHardCap: injQuery.chars <= cfg.inject.hardCapChars,
    queryContainsJunctionPin: injQuery.text.includes('junction 副本'),
    queryItems: injQuery.items.length,
    queryChars: injQuery.chars,
    queryDropped: injQuery.dropped,
    coldStartNonEmpty: injCold.text.length > 0,
    coldStartItems: injCold.items.length,
    coldStartChars: injCold.chars,
    coldStartWithinHardCap: injCold.chars <= cfg.inject.hardCapChars,
    sectionNameInText: injQuery.text.includes('## Project memory (evolve)'),
  };
}

/* ------------------------------------------------------------------ */
/* 4. Auto-evolution: repeated errors become a memory, then injected   */
/* ------------------------------------------------------------------ */

const sessProject = ensureProject(db, ROOT, { now: tick() }).id;
const errSample = 'spawnSync java ENOENT: PackageHap failed';
for (let i = 0; i < 3; i += 1) {
  bumpSignal(db, cfg, { projectId: sessProject, sessionId: 'sess-eff-1', kind: 'error', sample: errSample, at: tick() });
}
noteTurn(db, { sessionId: 'sess-eff-1', projectId: sessProject, turns: 3, now: tick() });
const reflected = reflectSession({ db, cfg, tokenizer, now: tick() }, { sessionId: 'sess-eff-1' });

let autoEvolve = { reflect: reflected, errorMemoryActive: false, injectedIntoPrompt: false, path: null };
const errMemory = db.get("SELECT id, status FROM memory WHERE title LIKE '重复错误：%spawnSync%' ORDER BY created_at DESC LIMIT 1");
if (errMemory) {
  autoEvolve.errorMemoryActive = errMemory.status === 'active';
  const inj = buildInjection(db, tokenizer, cfg, { projectId: sessProject, query: 'java 找不到 构建失败', now: clock() });
  autoEvolve.injectedIntoPrompt = inj.text.includes('重复错误：');
  autoEvolve.path = 'auto-applied';
} else {
  // If tiered approval held it back, approve the pending proposal and retry.
  const pending = db.get("SELECT id FROM proposal WHERE kind = 'memory_write' AND status = 'pending' ORDER BY created_at DESC LIMIT 1");
  if (pending) {
    const approved = approveProposal(db, cfg, pending.id, { actor: 'user', note: 'efficacy test', now: clock() }, { tokenizer });
    autoEvolve.path = `proposal:${approved?.path ?? 'approved'}`;
    const inj = buildInjection(db, tokenizer, cfg, { projectId: sessProject, query: 'java 找不到 构建失败', now: clock() });
    autoEvolve.errorMemoryActive = Boolean(db.get("SELECT id FROM memory WHERE title LIKE '重复错误：%spawnSync%' AND status = 'active'"));
    autoEvolve.injectedIntoPrompt = inj.text.includes('重复错误：');
  }
}

/* ------------------------------------------------------------------ */
/* 5. Repeated demand becomes a skill draft; approve; skill exists     */
/* ------------------------------------------------------------------ */

const demandSample = '把会话导出成 markdown 交付文档';
for (let i = 0; i < 3; i += 1) {
  bumpSignal(db, cfg, { projectId: sessProject, sessionId: 'sess-eff-1', kind: 'demand', sample: demandSample, at: tick() });
}
noteTurn(db, { sessionId: 'sess-eff-1', projectId: sessProject, turns: 6, now: tick() });
reflectSession({ db, cfg, tokenizer, now: tick() }, { sessionId: 'sess-eff-1' });
const skillProposal = db.get("SELECT id FROM proposal WHERE kind = 'skill_create' AND status = 'pending' ORDER BY created_at DESC LIMIT 1");
let skillFlow = { proposalCreated: Boolean(skillProposal), approved: false, skillVisible: false, version: null };
if (skillProposal) {
  approveProposal(db, cfg, skillProposal.id, { actor: 'user', note: 'efficacy test', now: clock() }, { tokenizer });
  skillFlow.approved = true;
  const skills = listSkills(db, sessProject, { limit: 50 });
  const hit = skills.find((row) => row.name.startsWith('task-'));
  skillFlow.skillVisible = Boolean(hit);
  skillFlow.version = hit ? Number(hit.current_version) : null;
}

/* ------------------------------------------------------------------ */
/* 6. Undo: apply then rollback restores the prior state               */
/* ------------------------------------------------------------------ */

const beforeRollback = db.get('SELECT COUNT(*) AS n FROM memory').n;
const rollbackProposalCreated = createProposal(
  db,
  cfg,
  {
    kind: 'memory_write',
    projectId: sessProject,
    origin: 'reflect',
    confidence: 0.6,
    payload: { kind: 'fact', title: '回滚验证：这条应当被撤销', body: 'apply 之后 rollback 应当把它移除。' },
    now: tick(),
  },
  { tokenizer },
);
const rbPath = rollbackProposalCreated.path;
if (rbPath !== 'auto') {
  approveProposal(db, cfg, rollbackProposalCreated.proposal.id, { actor: 'user', now: clock() }, { tokenizer });
}
const appliedId = db.get("SELECT id FROM memory WHERE title = '回滚验证：这条应当被撤销'").id;
const afterApply = db.get('SELECT COUNT(*) AS n FROM memory').n;
const activeBefore = db.get("SELECT COUNT(*) AS n FROM memory WHERE status IN ('active','stale')").n;
rollbackProposal(db, cfg, rollbackProposalCreated.proposal.id, { actor: 'user', now: clock(), tokenizer });
const rolledRow = appliedId ? db.get('SELECT status FROM memory WHERE id = ?', appliedId) : null;
const activeAfter = db.get("SELECT COUNT(*) AS n FROM memory WHERE status IN ('active','stale')").n;
const injAfterRollback = buildInjection(db, tokenizer, cfg, { projectId: sessProject, query: '回滚验证 撤销', now: clock() });
const rollbackChecks = {
  applyPath: rbPath,
  memoryAddedOnApply: afterApply === beforeRollback + 1,
  rollbackSemantics: 'tombstone (soft, recoverable)',
  rowTombstoned: rolledRow?.status === 'tombstone',
  activePoolRestored: activeAfter === activeBefore - 1,
  goneFromInjection: !injAfterRollback.text.includes('回滚验证'),
};

// Reject path: with low-risk auto-apply explicitly off, a proposal must wait
// for approval and rejecting it leaves the store untouched.
const rejectedBefore = db.get("SELECT COUNT(*) AS n FROM memory WHERE status IN ('active','stale')").n;
const savedLowRiskAuto = cfg.approval.lowRiskAuto;
cfg.approval.lowRiskAuto = false;
const rej = createProposal(db, cfg, { kind: 'memory_write', projectId: sessProject, origin: 'reflect', confidence: 0.9, payload: { kind: 'fact', title: '不应写入：拒绝验证', body: 'x' }, now: tick() }, { tokenizer });
const heldForApproval = rej.path !== 'auto';
if (heldForApproval) rejectProposal(db, rej.proposal.id, { actor: 'user', now: clock() });
cfg.approval.lowRiskAuto = savedLowRiskAuto;
const rejectChecks = { heldForApproval, storeUntouched: db.get("SELECT COUNT(*) AS n FROM memory WHERE status IN ('active','stale')").n === rejectedBefore };

/* ------------------------------------------------------------------ */
/* 7. REAL production DB: read-only copy, what has it actually done?   */
/* ------------------------------------------------------------------ */

const realDbDir = realDbDirArg ?? path.join(os.homedir(), '.dsh-evolve-ultimate');
const prod = { source: realDbDir, copied: false, tables: {}, notes: [] };
try {
  const tmpDir = path.dirname(outputJson);
  for (const suffix of ['', '-wal', '-shm']) {
    const src = path.join(realDbDir, `evolve.db${suffix}`);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tmpDir, `prod-copy-evolve.db${suffix}`));
  }
  const { openDatabase } = await load('src/db.js');
  const pdb = openDatabase(path.join(tmpDir, 'prod-copy-evolve.db'));
  const tableRows = pdb.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' AND name NOT LIKE '%_data%' AND name NOT LIKE '%_idx%' AND name NOT LIKE '%_config%'").map((r) => r.name);
  const countTable = (name) => {
    try {
      return Number(pdb.get(`SELECT COUNT(*) AS n FROM ${name}`).n);
    } catch {
      return null;
    }
  };
  for (const t of tableRows) prod.tables[t] = countTable(t);
  const memByStatus = pdb.all('SELECT status, COUNT(*) AS n FROM memory GROUP BY status').map((r) => `${r.status}:${r.n}`).join(', ');
  const memTotal = countTable('memory');
  const latest = pdb.get('SELECT MAX(created_at) AS t FROM memory');
  const latestSkill = pdb.get('SELECT MAX(created_at) AS t FROM skill');
  const latestAudit = pdb.get('SELECT MAX(at) AS t FROM audit').t ?? pdb.get('SELECT MAX(created_at) AS t FROM audit')?.t;
  const proposals = pdb.all('SELECT kind, status, COUNT(*) AS n FROM proposal GROUP BY kind, status').map((r) => `${r.kind}/${r.status}:${r.n}`);
  const projects = pdb.all('SELECT root FROM project').map((r) => r.root);
  const topActive = pdb.get("SELECT project_id AS id, COUNT(*) AS n FROM memory WHERE status IN ('active','stale') GROUP BY project_id ORDER BY n DESC LIMIT 1");
  const realInjCold = topActive
    ? buildInjection(pdb, tokenizer, cfg, { projectId: topActive.id, query: '', now: Date.now() })
    : { text: '', items: [], chars: 0 };
  const realInjQuery = topActive
    ? buildInjection(pdb, tokenizer, cfg, { projectId: topActive.id, query: '插件 安装 失败 排查', now: Date.now() })
    : { text: '', items: [], chars: 0 };
  prod.notes.push(`top active project id: ${topActive?.id ?? null} (${topActive?.n ?? 0} active memories)`);
  prod.notes.push(`memory by status: ${memByStatus}`);
  prod.notes.push(`latest memory created_at: ${latest?.t ?? null}`);
  prod.notes.push(`latest skill created_at: ${latestSkill?.t ?? null}`);
  prod.notes.push(`latest audit at: ${latestAudit ?? null}`);
  prod.notes.push(`proposals: ${proposals.join('; ') || 'none'}`);
  prod.notes.push(`projects: ${projects.join(' | ')}`);
  prod.realInjection = {
    coldStart: { chars: realInjCold.chars, items: realInjCold.items.length, titles: realInjCold.items.map((i) => i.title), withinHardCap: realInjCold.chars <= cfg.inject.hardCapChars },
    query: { chars: realInjQuery.chars, items: realInjQuery.items.length, titles: realInjQuery.items.map((i) => i.title), withinHardCap: realInjQuery.chars <= cfg.inject.hardCapChars },
  };
  pdb.close();
  prod.copied = true;
} catch (error) {
  prod.notes.push(`real-db check failed: ${String(error?.message ?? error)}`);
}

/* ------------------------------------------------------------------ */
/* Report                                                              */
/* ------------------------------------------------------------------ */

const verdict = {
  corpusSeeded: corpusCount,
  recallTop3: `${retrieval.top3}/${retrieval.total}`,
  recallTop1: `${retrieval.top1}/${retrieval.total}`,
  naiveBaselineTop3: `${retrieval.naiveTop3}/${retrieval.total}`,
  injectionWorks: injectionChecks.queryTextNonEmpty && injectionChecks.queryContainsJunctionPin && injectionChecks.queryWithinHardCap,
  coldStartWorks: injectionChecks.coldStartNonEmpty,
  autoEvolveWorks: autoEvolve.errorMemoryActive && autoEvolve.injectedIntoPrompt,
  skillFlowWorks: skillFlow.approved && skillFlow.skillVisible,
  rollbackWorks: rollbackChecks.rowTombstoned && rollbackChecks.goneFromInjection && rollbackChecks.activePoolRestored,
  rejectWorks: rejectChecks.heldForApproval && rejectChecks.storeUntouched,
  realDbHasActivity: prod.copied && (prod.tables.memory ?? 0) + (prod.tables.proposal ?? 0) + (prod.tables.audit ?? 0) > 0,
};

const report = { generatedAt: new Date().toISOString(), pluginRoot, corpusCount, retrieval, injection: injectionChecks, autoEvolve, skillFlow, rollback: rollbackChecks, reject: rejectChecks, production: prod, verdict };

fs.writeFileSync(outputJson, JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(verdict, null, 2));
console.log('--- retrieval detail ---');
for (const q of retrieval.queries) console.log(`rank=${String(q.rank).padEnd(4)} top1=${q.hitTop1 ? 'Y' : 'n'} top3=${q.hitTop3 ? 'Y' : 'n'} naive=${q.naiveHitTop3 ? 'Y' : 'n'}  ${q.query}`);
console.log('--- production notes ---');
for (const n of prod.notes) console.log(n);
if (prod.realInjection) console.log('real injection:', JSON.stringify(prod.realInjection));