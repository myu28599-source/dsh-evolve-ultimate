import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';
import { fakeContext } from '../test/helpers.js';

const ROOT = 'C:\\work\\alpha';
const dir = mkdtempSync(join(tmpdir(), 'evolve-dbg-'));
const fake = fakeContext({ root: ROOT });
const engine = apply(fake.ctx, { dataDir: dir });
await fake.ctx.emit('agent/created', { agent: { id: 's1' }, source: 'startup' });

for (let i = 0; i < 3; i += 1) {
  await fake.ctx.emit('session/event', { id: 's1', header: { cwd: ROOT } }, {
    type: 'user/message',
    seq: i,
    data: { message: { content: [{ type: 'text', text: '再帮我跑一次构建并检查产物' }] } },
  });
  await fake.ctx.emit('session/event', { id: 's1', header: { cwd: ROOT } }, {
    type: 'turn/end',
    seq: 10 + i,
    data: { turn: i + 1, reason: { kind: 'completed' } },
  });
}

const run = await fake.tools.get('evolve_scheduler').execute({ action: 'run', isIdle: true }, { agent: { id: 's1' } });
console.log('cycle1', run.claimed, run.done, run.details);
const run2 = await fake.tools.get('evolve_scheduler').execute({ action: 'run', isIdle: true }, { agent: { id: 's1' } });
console.log('cycle2', run2.claimed, run2.done, run2.details);
const rows = engine.db.all("SELECT id, kind, status, payload_json, origin FROM proposal WHERE kind = 'skill_create'");
for (const row of rows) {
  const payload = JSON.parse(row.payload_json);
  console.log(row.id, row.origin, row.status, payload.name, '| desc:', payload.description);
}
console.log('signals', JSON.stringify(engine.db.all('SELECT * FROM demand_signal')));
console.log('tasks', JSON.stringify(engine.db.all('SELECT kind, status, dedupe_key FROM scheduler_task'), null, 2));
for (const dispose of [...fake.disposers].reverse()) if (typeof dispose === 'function') dispose();
rmSync(dir, { recursive: true, force: true });
