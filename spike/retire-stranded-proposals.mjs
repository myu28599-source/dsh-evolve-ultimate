// One-off maintenance: retire proposals stranded in `approved` with no `_applied`
// block by the pre-fix dedupe throw. Rows are kept (status -> rejected) and each
// gets an audit line, so nothing is silently deleted.
import { DatabaseSync } from 'node:sqlite';

const dbPath = process.argv[2];
const write = process.argv.includes('--write');
const db = new DatabaseSync(dbPath, { readOnly: !write });

const NOTE = 'maintenance: stranded in approved by the pre-fix dedupe throw (fix shipped in v2.0.0); retired without applying';

const rows = db
  .prepare(
    `SELECT id, kind, project_id, origin_session, created_at, payload_json
       FROM proposal
      WHERE status = 'approved' AND payload_json NOT LIKE '%"_applied"%'`,
  )
  .all();

console.log('target rows =', rows.length);
const byKind = {};
for (const r of rows) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
console.log('by kind =', byKind);

if (!write) {
  console.log('dry run — pass --write to apply');
  db.close();
  process.exit(0);
}

const now = Date.now();
let retired = 0;
db.exec('BEGIN IMMEDIATE');
try {
  const update = db.prepare(
    `UPDATE proposal
        SET status = 'rejected', decided_by = 'maintenance', decided_at = ?, decision_note = ?
      WHERE id = ? AND status = 'approved'`,
  );
  const audit = db.prepare(
    `INSERT INTO audit(at, actor, action, target_kind, target_id, project_id, session_id, seq,
                       decision, note, meta_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  );
  for (const r of rows) {
    const changed = Number(update.run(now, NOTE, r.id).changes);
    if (changed !== 1) continue;
    retired += 1;
    audit.run(
      now,
      'maintenance',
      'proposal.retired-stranded',
      r.kind,
      r.id,
      r.project_id ?? null,
      r.origin_session ?? null,
      null,
      'retired',
      NOTE,
      JSON.stringify({ previousStatus: 'approved', applied: false }),
    );
  }
  db.exec('COMMIT');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}

console.log('retired =', retired);
const after = db.prepare("SELECT status, COUNT(*) c FROM proposal GROUP BY status ORDER BY status").all();
console.log('proposal status after:', after.map((r) => `${r.status}=${r.c}`).join(', '));
db.close();
