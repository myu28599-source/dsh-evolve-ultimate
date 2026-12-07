/**
 * Hard retirement for DSH native skills.
 *
 * Scanning native skills is read-only (see native-skills.js); moving one out
 * of the Harness skill store is not. Retirement therefore only happens
 * through a high-risk `native_skill_retire` proposal: the skill's whole
 * directory is renamed into `<dataDir>/quarantine/native-skills/` with a
 * manifest, never deleted, and restoring is a rename back. If DSH later
 * reinstalls the same skill (an upgrade putting the file back), the audit
 * flags it as resurrected and restore refuses to overwrite it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nativeSkillRoots } from './native-skills.js';
import { sha1 } from './text.js';

export const quarantineRoot = (dataDir) => path.join(String(dataDir ?? ''), 'quarantine', 'native-skills');

const stampOf = (now) => {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
};

/**
 * Safety gate for retirement: the skill directory must sit directly inside
 * one of the allowlisted native roots, and its name must be a plain,
 * non-hidden directory name. Anything else is refused before any fs write.
 */
export function assertRetirable(item, { env = process.env, home = os.homedir(), cfg = {} } = {}) {
  const dirName = String(item?.dirName ?? '');
  if (!dirName || dirName.startsWith('.') || dirName.includes('/') || dirName.includes('\\') || dirName === '..') {
    throw new Error(`evolve: refusing to retire native skill with unsafe directory name "${dirName}"`);
  }
  const sourcePath = String(item?.sourcePath ?? '');
  if (!sourcePath) throw new Error('evolve: native skill has no sourcePath to retire');
  const skillDir = path.resolve(path.dirname(sourcePath));
  const roots = nativeSkillRoots({ env, home, cfg });
  const inside = roots.some((root) => path.resolve(path.dirname(skillDir)) === path.resolve(root.path));
  if (!inside) {
    throw new Error(`evolve: refusing to retire ${skillDir}: not inside an allowlisted native skill root`);
  }
  if (path.basename(skillDir) !== dirName) {
    throw new Error(`evolve: refusing to retire ${skillDir}: directory does not match "${dirName}"`);
  }
  return skillDir;
}

/** Move a native skill directory into quarantine and write its manifest. */
export function quarantineNativeSkill({ dataDir, item, env = process.env, home = os.homedir(), cfg = {}, now = Date.now(), proposalId = null } = {}) {
  if (!dataDir) throw new Error('evolve: native skill retirement needs a dataDir for the quarantine area');
  const skillDir = assertRetirable(item, { env, home, cfg });
  if (!fs.existsSync(skillDir)) throw new Error(`evolve: native skill directory ${skillDir} no longer exists`);
  const root = quarantineRoot(dataDir);
  fs.mkdirSync(root, { recursive: true });
  const base = `${item.dirName}-${stampOf(now)}`;
  let target = path.join(root, base);
  let suffix = 2;
  while (fs.existsSync(target)) {
    target = path.join(root, `${base}-${suffix}`);
    suffix += 1;
  }
  let content = item.content;
  if (content == null) {
    try {
      content = fs.readFileSync(String(item.sourcePath ?? ''), 'utf8');
    } catch {
      content = '';
    }
  }
  const hash = sha1(String(content));
  fs.renameSync(skillDir, target);
  const manifest = {
    name: item.name,
    dirName: item.dirName,
    origin: item.origin ?? null,
    originalPath: skillDir,
    quarantinedAt: now,
    hash,
    proposalId: proposalId ?? null,
  };
  fs.writeFileSync(path.join(target, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { ...manifest, quarantinePath: target };
}

/** Every quarantine manifest on disk, newest first. */
export function listQuarantined({ dataDir } = {}) {
  if (!dataDir) return [];
  const root = quarantineRoot(dataDir);
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      out.push({ ...manifest, quarantinePath: dir });
    } catch {
      /* a directory without a readable manifest is not a tracked quarantine */
    }
  }
  out.sort((a, b) => Number(b.quarantinedAt ?? 0) - Number(a.quarantinedAt ?? 0));
  return out;
}

/**
 * Move the newest quarantined copy of a skill back to its original path.
 * When the original path exists again (DSH reinstalled it), refuse with a
 * resurrected-conflict result instead of overwriting the fresh copy.
 */
export function restoreNativeSkill({ dataDir, name, now = Date.now() } = {}) {
  if (!dataDir) throw new Error('evolve: restoring a native skill needs a dataDir');
  const wanted = String(name ?? '');
  const entry = listQuarantined({ dataDir }).find((item) => item.name === wanted || item.dirName === wanted);
  if (!entry) return { ok: false, error: `no quarantined native skill named "${wanted}"` };
  if (fs.existsSync(entry.originalPath)) {
    return { ok: false, conflict: 'resurrected-conflict', name: entry.name, originalPath: entry.originalPath, quarantinePath: entry.quarantinePath };
  }
  fs.mkdirSync(path.dirname(entry.originalPath), { recursive: true });
  fs.renameSync(entry.quarantinePath, entry.originalPath);
  return { ok: true, name: entry.name, restoredPath: entry.originalPath, restoredAt: now };
}
