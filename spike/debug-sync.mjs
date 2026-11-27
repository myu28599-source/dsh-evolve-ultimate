import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { normalizeConfig } from '../src/config.js';
import { createTokenizer } from '../src/text.js';
import { ensureProject, remember, listMemories } from '../src/memory.js';
import { syncOnce, readSnapshot } from '../src/sync.js';

const ROOT = 'C:\\work\\alpha';
const dir = mkdtempSync(join(tmpdir(), 'evolve-syncdbg-'));
const mk = () => {
  const db = openDatabase(':memory:');
  const tokenizer = createTokenizer({ mode: 'bigram' });
  const cfg = normalizeConfig({ sync: { enabled: true, backend: 'dir' } });
  const project = ensureProject(db, ROOT, { now: 1000 });
  return { db, tokenizer, cfg, project };
};
const a = mk();
const b = mk();

remember(a.db, a.tokenizer, a.cfg, { projectId: a.project.id, title: '设备 A 的记忆', body: 'alpha', now: 2000 });
console.log('A push', JSON.stringify(syncOnce({ db: a.db, cfg: a.cfg, tokenizer: a.tokenizer, dir, now: 3000, direction: 'push' }).exported));
console.log('B pull', JSON.stringify(syncOnce({ db: b.db, cfg: b.cfg, tokenizer: b.tokenizer, dir, now: 4000, direction: 'pull' }).imported));
console.log('B memories', listMemories(b.db, b.project.id).map((r) => r.title));

remember(b.db, b.tokenizer, b.cfg, { projectId: b.project.id, title: '设备 B 的记忆', body: 'beta', now: 5000 });
console.log('B before push', listMemories(b.db, b.project.id).map((r) => r.title));
console.log('B push both', JSON.stringify(syncOnce({ db: b.db, cfg: b.cfg, tokenizer: b.tokenizer, dir, now: 6000, direction: 'both' })));
console.log('remote now', readSnapshot(join(dir, 'remote')).memories.map((r) => r.title));

const pulled = syncOnce({ db: a.db, cfg: a.cfg, tokenizer: a.tokenizer, dir, now: 7000, direction: 'pull' });
console.log('A pull', JSON.stringify(pulled.imported));
console.log('A memories', listMemories(a.db, a.project.id).map((r) => r.title));
console.log('A all rows', a.db.all('SELECT id, project_id, title FROM memory'));
console.log('dirs', readdirSync(dir));
rmSync(dir, { recursive: true, force: true });
