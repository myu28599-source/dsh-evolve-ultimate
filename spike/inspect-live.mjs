// Read-only inspection of the live profile database (evidence for the delivery report).
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
const candidates = [
  process.env.DSH_PROFILE_DIR ? join(process.env.DSH_PROFILE_DIR, '.dsh-evolve-ultimate', 'evolve.db') : null,
  join(home, '.dsh-evolve-ultimate', 'evolve.db'),
].filter(Boolean);
const file = candidates.find((candidate) => existsSync(candidate));
if (!file) {
  console.error('no database found in:', candidates);
  process.exit(1);
}
const db = new DatabaseSync(file, { readOnly: true });
const q = (sql, ...params) => db.prepare(sql).all(...params);

console.log('db:', file);
console.log('schema_version:', q('SELECT v FROM schema_meta')[0]);
console.log('projects:', q('SELECT id, root, name FROM project'));
console.log('memories:', q('SELECT id, kind, status, version, title FROM memory'));
console.log('memory_rev:', q('SELECT memory_id, version, change, created_by FROM memory_rev ORDER BY version'));
console.log('skills:', q('SELECT name, status, current_version, pinned FROM skill'));
console.log('skill_version:', q('SELECT skill_id, version, change_reason, created_by FROM skill_version'));
console.log('proposals:', q('SELECT id, kind, risk, status FROM proposal ORDER BY created_at'));
console.log('audit:', q('SELECT id, at, actor, action, decision FROM audit ORDER BY id'));
console.log('token_ledger rows:', q('SELECT COUNT(*) AS n FROM token_ledger')[0]);
console.log('scheduler_task:', q('SELECT kind, status, dedupe_key FROM scheduler_task'));
console.log('scheduler_run:', q('SELECT id, reason, status, claimed, done FROM scheduler_run'));
console.log('reflect_log:', q('SELECT session_id, turns, reflected_turns FROM reflect_log'));
console.log('kv:', q('SELECT k, v FROM kv'));
db.close();
