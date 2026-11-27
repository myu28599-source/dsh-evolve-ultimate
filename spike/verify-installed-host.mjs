// Verifies the *installed* artifact (profile junction) under the real Host runtime:
// Electron-as-Node, built-in node:sqlite/FTS5, native jieba dictionary.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const profileDir = process.env.DSH_PROFILE_DIR;
const pluginDir = join(profileDir, 'node_modules', 'dsh-evolve-ultimate');
const { createEngine } = await import(`file:///${pluginDir.replace(/\\/g, '/')}/index.js`);

const dataDir = mkdtempSync(join(tmpdir(), 'evolve-host-'));
const root = 'E:\\DeepSeek harness\\测试工程';
let clock = 1_700_000_000_000;
const engine = createEngine(
  { dataDir, sync: { enabled: false } },
  { resolveCwd: () => root, clock: () => clock, env: {}, home: process.env.USERPROFILE },
);

const report = { runtime: process.versions, dataDir, steps: [] };
await engine.init();
report.steps.push({ step: 'init', tokenizer: engine.tokenizer.kind, reason: engine.tokenizer.reason });

const tools = new Map(engine.toolset.definitions.map((definition) => [definition.name, definition]));
const exec = { agent: { id: 'host-session' } };

const write = await tools.get('evolve_remember').execute(
  { kind: 'decision', title: '宿主运行时写入测试', body: '在 Electron 宿主进程内写入的中文记忆' },
  exec,
);
report.steps.push({ step: 'remember', ...write });

const recall = await tools.get('evolve_recall').execute({ query: '宿主运行时中文记忆' }, exec);
report.steps.push({ step: 'recall', count: recall.count, score: recall.items[0]?.score ?? null, mode: recall.mode });

const saved = await tools.get('evolve_skill_save').execute(
  { name: 'host-runtime-check', description: 'd', content: '# host runtime check\n1. step' },
  exec,
);
report.steps.push({ step: 'skill_save', risk: saved.risk, path: saved.path, status: saved.status });

const approved = await tools.get('evolve_review').execute({ action: 'approve', id: saved.proposalId }, exec);
report.steps.push({ step: 'approve', applied: approved.applied });

const provider = engine.skillProvider;
const catalog = await provider.list({ cwd: root });
report.steps.push({ step: 'skill_catalog', names: catalog.map((entry) => entry.name) });

const def = await provider.get(catalog[0], { cwd: root });
report.steps.push({ step: 'skill_content', hasSteps: /step/.test(def.content), provider: def.provider });

const status = await tools.get('evolve_status').execute({}, exec);
report.steps.push({
  step: 'status',
  schemaVersion: status.schemaVersion,
  tokenizer: status.tokenizer,
  counts: status.counts,
  dataDir: status.dataDir,
});

const flush = await tools.get('evolve_scheduler').execute({ action: 'run', isIdle: true }, exec);
report.steps.push({ step: 'scheduler', status: flush.status, done: flush.done ?? null });

engine.close();
rmSync(dataDir, { recursive: true, force: true });
console.log(JSON.stringify(report, null, 2));
