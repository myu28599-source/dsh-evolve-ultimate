/**
 * Sync layer: portable JSONL snapshots plus a local-folder backend.
 *
 * SQLite files are never copied between devices — a WAL pair is not a sync
 * format. Instead the engine exports canonical rows, merges them with the
 * remote copy, records every divergence as a conflict row, and keeps the
 * previous export so a bad pull can be rolled back.
 *
 * `backend: 'git'` writes the same files into a working tree; committing and
 * pushing stay with the user's own git tooling. `backend: 'dir'` is the same
 * thing on a synced folder, and it is what the tests exercise.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { newId } from './ids.js';
import { sha1 } from './text.js';

export const FILES = {
  projects: 'projects.jsonl',
  memories: 'memories.jsonl',
  memoryRev: 'memory_rev.jsonl',
  skills: 'skills.jsonl',
  skillVersions: 'skill_versions.jsonl',
};

const MANIFEST = 'manifest.json';

/** Stable JSON: sorted keys, so identical content always hashes the same. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function rowHash(row, fields) {
  const picked = {};
  for (const field of fields) picked[field] = row[field] ?? null;
  return sha1(canonical(picked));
}

export const MEMORY_FIELDS = [
  'id',
  'project_id',
  'kind',
  'title',
  'body',
  'tags',
  'status',
  'confidence',
  'pinned',
  'version',
  'updated_at',
  'deleted_at',
];
export const SKILL_FIELDS = [
  'id',
  'name',
  'project_id',
  'description',
  'when_to_use',
  'status',
  'pinned',
  'current_version',
  'updated_at',
];

const readJsonl = (file) => {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
};

const writeJsonl = (file, rows) => {
  writeFileSync(file, rows.map((row) => canonical(row)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
};

/** Export a full snapshot and return its revision. */
export function exportSnapshot({ db, dir, now = Date.now(), label = 'push' } = {}) {
  mkdirSync(dir, { recursive: true });
  const projects = db.all('SELECT * FROM project');
  const memories = db.all('SELECT * FROM memory');
  const memoryRev = db.all('SELECT * FROM memory_rev');
  const skills = db.all('SELECT * FROM skill');
  const skillVersions = db.all('SELECT * FROM skill_version');
  writeJsonl(join(dir, FILES.projects), projects);
  writeJsonl(join(dir, FILES.memories), memories);
  writeJsonl(join(dir, FILES.memoryRev), memoryRev);
  writeJsonl(join(dir, FILES.skills), skills);
  writeJsonl(join(dir, FILES.skillVersions), skillVersions);

  const counts = {
    projects: projects.length,
    memories: memories.length,
    memoryRev: memoryRev.length,
    skills: skills.length,
    skillVersions: skillVersions.length,
  };
  const manifest = {
    schema: 1,
    rev: `${now.toString(36)}-${sha1(canonical(counts)).slice(0, 6)}`,
    exportedAt: now,
    label,
    counts,
    hashes: {
      memories: sha1(canonical(memories.map((row) => rowHash(row, MEMORY_FIELDS)))),
      skills: sha1(canonical(skills.map((row) => rowHash(row, SKILL_FIELDS)))),
    },
  };
  writeFileSync(join(dir, MANIFEST), JSON.stringify(manifest, null, 2), 'utf8');
  return { dir, manifest, counts };
}

export function readSnapshot(dir) {
  if (!dir || !existsSync(join(dir, MANIFEST))) return null;
  const manifest = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8'));
  return {
    dir,
    manifest,
    projects: readJsonl(join(dir, FILES.projects)),
    memories: readJsonl(join(dir, FILES.memories)),
    memoryRev: readJsonl(join(dir, FILES.memoryRev)),
    skills: readJsonl(join(dir, FILES.skills)),
    skillVersions: readJsonl(join(dir, FILES.skillVersions)),
  };
}

function decide(local, remote, cfg, fields) {
  const localHash = rowHash(local, fields);
  const remoteHash = rowHash(remote, fields);
  if (localHash === remoteHash) return { action: 'same', localHash, remoteHash };
  if (cfg.sync.conflictPolicy === 'first-writer') {
    const localAt = Number(local.updated_at) || 0;
    const remoteAt = Number(remote.updated_at) || 0;
    if (remoteAt < localAt) return { action: 'remote', localHash, remoteHash };
    if (localAt < remoteAt) return { action: 'local', localHash, remoteHash };
    return { action: 'conflict', reason: 'same-timestamp', localHash, remoteHash };
  }
  // version-first (default): the higher revision wins, ties are conflicts.
  const localV = Number(local.version ?? local.current_version) || 0;
  const remoteV = Number(remote.version ?? remote.current_version) || 0;
  if (remoteV > localV) return { action: 'remote', localHash, remoteHash };
  if (remoteV < localV) return { action: 'local', localHash, remoteHash };
  return { action: 'conflict', reason: 'version-tie', localHash, remoteHash };
}

/** Compare local rows with a remote snapshot without touching either side. */
export function planMerge({ db, remote, cfg } = {}) {
  const plan = { projects: [], memories: [], skills: [], conflicts: [], keptLocal: [], same: 0 };

  for (const row of remote.projects) {
    const local = db.get('SELECT * FROM project WHERE id = ?', row.id);
    if (!local) plan.projects.push(row);
  }

  for (const row of remote.memories) {
    const local = db.get('SELECT * FROM memory WHERE id = ?', row.id);
    if (!local) {
      plan.memories.push({ action: 'insert', row });
      continue;
    }
    const decision = decide(local, row, cfg, MEMORY_FIELDS);
    if (decision.action === 'remote') plan.memories.push({ action: 'update', row });
    else if (decision.action === 'conflict') {
      plan.conflicts.push({ kind: 'memory', id: row.id, local, remote: row, ...decision });
    } else if (decision.action === 'local') plan.keptLocal.push({ kind: 'memory', id: row.id });
    else plan.same += 1;
  }

  for (const row of remote.skills) {
    const local = db.get('SELECT * FROM skill WHERE id = ?', row.id);
    if (!local) {
      plan.skills.push({ action: 'insert', row });
      continue;
    }
    const decision = decide(local, row, cfg, SKILL_FIELDS);
    if (decision.action === 'remote') plan.skills.push({ action: 'update', row });
    else if (decision.action === 'conflict') {
      plan.conflicts.push({ kind: 'skill', id: row.id, local, remote: row, ...decision });
    } else if (decision.action === 'local') plan.keptLocal.push({ kind: 'skill', id: row.id });
    else plan.same += 1;
  }

  return plan;
}

function indexImportedMemory(db, tokenizer, row) {
  if (!tokenizer) return;
  db.run('DELETE FROM memory_fts WHERE memory_id = ?', row.id);
  db.run('DELETE FROM memory_bigram WHERE memory_id = ?', row.id);
  db.run(
    'INSERT INTO memory_fts(memory_id, tok_title, tok_body, tok_tags) VALUES (?,?,?,?)',
    row.id,
    tokenizer.indexText(row.title ?? ''),
    tokenizer.indexText(row.body ?? ''),
    tokenizer.indexText(row.tags ?? ''),
  );
  for (const gram of new Set([...tokenizer.grams(row.title ?? ''), ...tokenizer.grams(row.tags ?? '')])) {
    db.run('INSERT OR IGNORE INTO memory_bigram(memory_id, gram) VALUES (?,?)', row.id, gram);
  }
}

/** Apply a plan: insert/update winners and record every conflict. */
export function applyPlan({ db, plan, tokenizer, cfg, now = Date.now() } = {}) {
  const summary = { projects: 0, memories: 0, skills: 0, versions: 0, conflicts: 0 };
  db.tx(() => {
    for (const row of plan.projects) {
      db.run(
        'INSERT INTO project(id, root, name, first_seen_at, last_seen_at, settings_json) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING',
        row.id,
        row.root,
        row.name,
        Number(row.first_seen_at) || now,
        Number(row.last_seen_at) || now,
        row.settings_json ?? '{}',
      );
      summary.projects += 1;
    }
    for (const item of plan.memories) {
      const row = item.row;
      if (item.action === 'insert') {
        db.run(
          `INSERT INTO memory(id, project_id, kind, title, body, tags, norm_key, tier, status, source,
                              source_session, source_seq, evidence, confidence, reversible, pinned, hits,
                              last_hit_at, heat, version, merge_of, created_at, updated_at, deleted_at,
                              deleted_reason, meta_json)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          row.id,
          row.project_id,
          row.kind,
          row.title,
          row.body ?? '',
          row.tags ?? '',
          row.norm_key ?? sha1(`${row.id}`),
          row.tier ?? 'normal',
          row.status ?? 'active',
          row.source ?? 'sync',
          row.source_session ?? null,
          row.source_seq ?? null,
          row.evidence ?? null,
          Number(row.confidence ?? 0.6),
          Number(row.reversible ?? 1),
          Number(row.pinned ?? 0),
          Number(row.hits ?? 0),
          row.last_hit_at ?? null,
          Number(row.heat ?? 0),
          Number(row.version ?? 1),
          row.merge_of ?? null,
          Number(row.created_at) || now,
          Number(row.updated_at) || now,
          row.deleted_at ?? null,
          row.deleted_reason ?? null,
          row.meta_json ?? '{}',
        );
      } else {
        db.run(
          `UPDATE memory SET title = ?, body = ?, tags = ?, status = ?, confidence = ?, pinned = ?,
                             version = ?, updated_at = ?, deleted_at = ?, deleted_reason = ?
           WHERE id = ?`,
          row.title,
          row.body ?? '',
          row.tags ?? '',
          row.status ?? 'active',
          Number(row.confidence ?? 0.6),
          Number(row.pinned ?? 0),
          Number(row.version ?? 1),
          Number(row.updated_at) || now,
          row.deleted_at ?? null,
          row.deleted_reason ?? null,
          row.id,
        );
        db.run('DELETE FROM memory_fts WHERE memory_id = ?', row.id);
        db.run('DELETE FROM memory_bigram WHERE memory_id = ?', row.id);
      }
      indexImportedMemory(db, tokenizer, row);
      summary.memories += 1;
    }
    for (const rev of plan.remoteRevs ?? []) {
      db.run(
        'INSERT OR IGNORE INTO memory_rev(memory_id, version, title, body, tags, change, created_at, created_by, hash) VALUES (?,?,?,?,?,?,?,?,?)',
        rev.memory_id,
        rev.version,
        rev.title,
        rev.body,
        rev.tags ?? '',
        rev.change ?? 'sync',
        Number(rev.created_at) || now,
        rev.created_by ?? 'sync',
        rev.hash ?? sha1(`${rev.memory_id}:${rev.version}`),
      );
      summary.versions += 1;
    }
    for (const item of plan.skills) {
      const row = item.row;
      if (item.action === 'insert') {
        db.run(
          `INSERT INTO skill(id, name, project_id, description, when_to_use, status, pinned,
                             current_version, invocation_json, calls, successes, failures, last_used_at,
                             source, confidence, created_at, updated_at, deleted_at, meta_json)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          row.id,
          row.name,
          row.project_id ?? null,
          row.description ?? '',
          row.when_to_use ?? null,
          row.status ?? 'active',
          Number(row.pinned ?? 0),
          Number(row.current_version ?? 1),
          row.invocation_json ?? '{"modelInvocable":true,"userInvocable":true}',
          Number(row.calls ?? 0),
          Number(row.successes ?? 0),
          Number(row.failures ?? 0),
          row.last_used_at ?? null,
          row.source ?? 'sync',
          Number(row.confidence ?? 0.6),
          Number(row.created_at) || now,
          Number(row.updated_at) || now,
          row.deleted_at ?? null,
          row.meta_json ?? '{}',
        );
      } else {
        db.run(
          `UPDATE skill SET description = ?, when_to_use = ?, status = ?, pinned = ?, current_version = ?,
                            updated_at = ?, deleted_at = ?
            WHERE id = ?`,
          row.description ?? '',
          row.when_to_use ?? null,
          row.status ?? 'active',
          Number(row.pinned ?? 0),
          Number(row.current_version ?? 1),
          Number(row.updated_at) || now,
          row.deleted_at ?? null,
          row.id,
        );
      }
      summary.skills += 1;
    }
    for (const version of plan.remoteSkillVersions ?? []) {
      db.run(
        'INSERT OR IGNORE INTO skill_version(skill_id, version, content, frontmatter_json, hash, change_reason, proposal_id, rollback_of, created_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
        version.skill_id,
        version.version,
        version.content,
        version.frontmatter_json ?? '{}',
        version.hash ?? sha1(version.content ?? ''),
        version.change_reason ?? 'sync',
        version.proposal_id ?? null,
        version.rollback_of ?? null,
        Number(version.created_at) || now,
        version.created_by ?? 'sync',
      );
      summary.versions += 1;
    }
    for (const conflict of plan.conflicts) {
      db.run(
        `INSERT INTO sync_conflict(id, scope, kind, entity_id, local_hash, remote_hash, local_json, remote_json,
                                   local_rev, remote_rev, status, detected_at, snapshot_ref)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        newId('cnf', now),
        'full',
        conflict.kind,
        conflict.id,
        conflict.localHash,
        conflict.remoteHash,
        canonical(conflict.local),
        canonical(conflict.remote),
        Number(conflict.local.version ?? conflict.local.current_version) || null,
        String(conflict.remote.version ?? conflict.remote.current_version ?? ''),
        'open',
        now,
        null,
      );
      summary.conflicts += 1;
    }
  });
  return summary;
}

/**
 * One sync pass. `direction`: 'push' (export), 'pull' (import), 'both'.
 * A snapshot of the local state is written before a pull so it can be undone.
 */
export function syncOnce({ db, cfg, tokenizer, dir, now = Date.now(), direction = 'both' } = {}) {
  if (!cfg.sync.enabled || cfg.sync.backend === 'none') {
    return { ok: false, skipped: 'sync-disabled' };
  }
  if (!dir) return { ok: false, skipped: 'no-directory' };
  const target = join(dir, 'remote');
  const snapshotRoot = join(dir, 'snapshots');
  mkdirSync(snapshotRoot, { recursive: true });

  const summary = { ok: true, direction, snapshot: null, exported: null, imported: null };
  let localBefore = null;
  if (direction === 'pull' || direction === 'both') {
    localBefore = exportSnapshot({ db, dir: join(snapshotRoot, `local-${now}`), now, label: 'pre-pull' });
    summary.snapshot = localBefore.dir;
  }

  if (direction === 'both') {
    const remote = readSnapshot(target);
    if (remote) {
      // Union merge: keep the remote file and add anything it lacks on export.
      const plan = planMergeWithVersions({ db, remote, cfg });
      summary.imported = applyPlan({ db, plan, tokenizer, cfg, now });
    }
  }

  if (direction === 'pull') {
    const remote = readSnapshot(target);
    if (remote) {
      const plan = planMergeWithVersions({ db, remote, cfg });
      summary.imported = applyPlan({ db, plan, tokenizer, cfg, now });
    } else {
      summary.imported = null;
    }
  }

  if (direction === 'push' || direction === 'both') {
    const exported = exportSnapshot({ db, dir: target, now, label: 'push' });
    summary.exported = { rev: exported.manifest.rev, counts: exported.counts };
  }

  db.run(
    `INSERT INTO sync_state(scope, backend, last_pull_at, last_push_at, local_rev, remote_rev, snapshot_dir)
     VALUES ('full', ?, ?, ?, ?, ?, ?)
     ON CONFLICT(scope) DO UPDATE SET last_pull_at = excluded.last_pull_at, last_push_at = excluded.last_push_at,
       local_rev = excluded.local_rev, remote_rev = excluded.remote_rev, snapshot_dir = excluded.snapshot_dir`,
    cfg.sync.backend,
    direction === 'pull' || direction === 'both' ? now : null,
    direction === 'push' || direction === 'both' ? now : null,
    Number(localBefore?.manifest?.exportedAt ?? 0),
    summary.exported?.rev ?? null,
    summary.snapshot,
  );
  return summary;
}

function planMergeWithVersions({ db, remote, cfg }) {
  const plan = planMerge({ db, remote, cfg });
  const memoryIds = new Set([...plan.memories.map((item) => item.row.id), ...plan.conflicts.filter((c) => c.kind === 'memory').map((c) => c.id)]);
  plan.remoteRevs = remote.memoryRev.filter((rev) => memoryIds.has(rev.memory_id));
  const skillIds = new Set([...plan.skills.map((item) => item.row.id), ...plan.conflicts.filter((c) => c.kind === 'skill').map((c) => c.id)]);
  plan.remoteSkillVersions = remote.skillVersions.filter((version) => skillIds.has(version.skill_id));
  return plan;
}

/** Resolve one open conflict by taking either side (or marking it ignored). */
export function resolveConflict({ db, cfg, tokenizer, id, take, now = Date.now() } = {}) {
  const conflict = db.get('SELECT * FROM sync_conflict WHERE id = ?', id);
  if (!conflict) throw new Error(`evolve: conflict ${id} not found`);
  if (conflict.status !== 'open') throw new Error(`evolve: conflict ${id} is ${conflict.status}`);
  const remoteRow = JSON.parse(conflict.remote_json);
  const localRow = JSON.parse(conflict.local_json);
  const plan = {
    projects: [],
    memories: conflict.kind === 'memory' && take === 'remote' ? [{ action: 'update', row: remoteRow }] : [],
    skills: conflict.kind === 'skill' && take === 'remote' ? [{ action: 'update', row: remoteRow }] : [],
    conflicts: [],
    keptLocal: [],
    same: 0,
    remoteRevs: [],
    remoteSkillVersions: [],
  };
  if (take === 'remote') applyPlan({ db, plan, tokenizer, cfg, now });
  const status = take === 'remote' ? 'resolved-remote' : take === 'local' ? 'resolved-local' : 'ignored';
  db.run('UPDATE sync_conflict SET status = ?, resolved_at = ?, resolution = ? WHERE id = ?', status, now, take, id);
  return { conflict: db.get('SELECT * FROM sync_conflict WHERE id = ?', id), applied: take === 'remote', kept: take === 'local' ? localRow.id ?? localRow.name : null };
}

/** Restore local rows from a pre-pull snapshot (remote-unaware, explicit undo). */
export function rollbackFromSnapshot({ db, cfg, tokenizer, snapshotDir, now = Date.now() } = {}) {
  const remote = readSnapshot(snapshotDir);
  if (!remote) throw new Error(`evolve: snapshot ${snapshotDir} not found`);
  const plan = planMergeWithVersions({ db, remote, cfg: { ...cfg, sync: { ...cfg.sync, conflictPolicy: 'first-writer' } } });
  // Force the snapshot to win: rewrite every entity as a remote update.
  plan.memories = remote.memories.map((row) => ({ action: db.get('SELECT id FROM memory WHERE id = ?', row.id) ? 'update' : 'insert', row }));
  plan.skills = remote.skills.map((row) => ({ action: db.get('SELECT id FROM skill WHERE id = ?', row.id) ? 'update' : 'insert', row }));
  plan.projects = remote.projects.filter((row) => !db.get('SELECT id FROM project WHERE id = ?', row.id));
  plan.remoteRevs = remote.memoryRev;
  plan.remoteSkillVersions = remote.skillVersions;
  plan.conflicts = [];
  const summary = applyPlan({ db, plan, tokenizer, cfg, now });
  db.run(
    'INSERT INTO sync_state(scope, backend, last_pull_at, snapshot_dir) VALUES (?,?,?,?) ON CONFLICT(scope) DO UPDATE SET snapshot_dir = excluded.snapshot_dir',
    'full',
    cfg.sync.backend,
    now,
    snapshotDir,
  );
  return summary;
}

export function syncStatus(db, cfg) {
  const state = db.get("SELECT * FROM sync_state WHERE scope = 'full'") ?? null;
  const conflicts = db.all('SELECT id, kind, entity_id, status, detected_at FROM sync_conflict ORDER BY detected_at DESC LIMIT 20');
  const open = db.get("SELECT COUNT(*) AS n FROM sync_conflict WHERE status = 'open'");
  return {
    enabled: Boolean(cfg.sync.enabled),
    backend: cfg.sync.backend,
    conflictPolicy: cfg.sync.conflictPolicy,
    state,
    openConflicts: Number(open?.n ?? 0),
    conflicts,
  };
}

/** Keep the newest N snapshots; older ones are removed. */
export function pruneSnapshots(dir, keep = 10) {
  const root = join(dir, 'snapshots');
  if (!existsSync(root)) return 0;
  const entries = readSnapshotDirs(root);
  let removed = 0;
  for (const entry of entries.slice(keep)) {
    rmSync(entry, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

function readSnapshotDirs(root) {
  const out = [];
  try {
    for (const name of readdirSync(root)) {
      const full = join(root, name);
      if (statSync(full).isDirectory()) out.push({ dir: full, at: statSync(full).mtimeMs });
    }
  } catch {
    return [];
  }
  return out.sort((a, b) => b.at - a.at).map((entry) => entry.dir);
}
