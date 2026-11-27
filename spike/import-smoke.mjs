// Smoke test: every module must import cleanly under plain Node (no Harness).
const modules = [
  '../src/config.js',
  '../src/db.js',
  '../src/text.js',
  '../src/ids.js',
  '../src/recall.js',
  '../src/budget.js',
  '../src/memory.js',
  '../src/skills.js',
  '../src/guard.js',
  '../src/proposal.js',
  '../src/ledger.js',
  '../src/signals.js',
  '../src/inject.js',
  '../src/ratelimit.js',
  '../src/scheduler.js',
  '../src/reflect.js',
  '../src/tools.js',
  '../index.js',
];

const results = [];
for (const spec of modules) {
  try {
    const mod = await import(spec);
    results.push({ module: spec, ok: true, exports: Object.keys(mod).length });
  } catch (error) {
    results.push({ module: spec, ok: false, error: `${error.name}: ${error.message}` });
  }
}
console.log(JSON.stringify(results, null, 2));
if (results.some((row) => !row.ok)) process.exitCode = 1;
