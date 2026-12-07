/**
 * Discovery of skills installed by DeepSeek Harness itself.
 *
 * This module only reads `SKILL.md` files from an allowlisted set of roots.
 * It never fetches and never runs git; the Evolve panel shows these skills
 * as a separate, clearly labelled group. Scanning stays read-only — the one
 * write path for native skills lives in native-retire.js and only runs
 * after a high-risk `native_skill_retire` proposal is approved, moving the
 * skill directory into a restorable quarantine area.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Minimal YAML-frontmatter reader for the keys DSH skills actually use. */
export function parseFrontmatter(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return {};
  const out = {};
  let key = null;
  let parts = [];
  const flush = () => {
    if (!key) return;
    if (parts[0] && /^[>|][+-]?$/.test(parts[0])) parts.shift();
    out[key] = parts
      .join(' ')
      .trim()
      .replace(/^['"]+/, '')
      .replace(/['"]+$/, '')
      .trim();
  };
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '---') break;
    const match = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (match) {
      flush();
      key = match[1];
      parts = [match[2]];
    } else if (key && /^\s+/.test(line)) {
      parts.push(line.trim());
    } else if (key && !line.trim()) {
      parts.push('');
    }
  }
  flush();
  return out;
}

function expandPath(value, home) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  // Always resolve: the `~` branch must go through path.resolve like the
  // plain branch below, otherwise a home that is not absolute on the
  // current platform (e.g. a Windows-style `C:/home` seen from POSIX)
  // yields a relative root while every other root is absolute.
  if (raw === '~') return path.resolve(home);
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.resolve(path.join(home, raw.slice(2)));
  return path.resolve(raw);
}

/** Roots are derived from DSH's own environment, never from page input. */
export function nativeSkillRoots({ env = process.env, home = os.homedir(), cfg = {} } = {}) {
  const roots = [];
  const seen = new Set();
  const add = (value, origin) => {
    const resolved = expandPath(value, home);
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    roots.push({ path: resolved, origin });
  };
  const dshHome = env.DSH_HOME;
  if (dshHome) add(path.join(String(dshHome), 'skills'), 'dsh-home');
  if (env.DSH_PROFILE_DIR) add(path.join(String(env.DSH_PROFILE_DIR), '.dsh', 'skills'), 'profile');
  const extras = cfg?.nativeSkills?.paths;
  if (Array.isArray(extras)) for (const extra of extras) add(extra, 'extra');
  return roots;
}

/** Read metadata for every DSH-installed skill. Full text stays in `content`. */
export function scanNativeSkills({ env = process.env, home = os.homedir(), cfg = {}, now = Date.now() } = {}) {
  const roots = nativeSkillRoots({ env, home, cfg });
  const skills = [];
  const byName = new Map();
  const errors = [];
  for (const root of roots) {
    let entries;
    try {
      entries = fs.readdirSync(root.path, { withFileTypes: true });
    } catch {
      continue; // An absent root is normal; do not fail the whole panel.
    }
    for (const entry of entries) {
      let isDir = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try {
          isDir = fs.statSync(path.join(root.path, entry.name)).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir || entry.name.startsWith('.')) continue;
      const sourcePath = path.join(root.path, entry.name, 'SKILL.md');
      try {
        if (!fs.statSync(sourcePath).isFile()) continue;
        const content = fs.readFileSync(sourcePath, 'utf8');
        const fm = parseFrontmatter(content);
        const name = String(fm.name || entry.name).trim();
        if (byName.has(name)) continue;
        const stat = fs.statSync(sourcePath);
        const item = {
          name,
          dirName: entry.name,
          description: String(fm.description || '').trim(),
          whenToUse: String(fm.whenToUse || '').trim(),
          version: String(fm.version || '').trim() || null,
          origin: root.origin,
          sourcePath,
          modifiedAt: stat.mtimeMs || now,
          content,
        };
        byName.set(name, true);
        skills.push(item);
      } catch (error) {
        errors.push({ path: sourcePath, error: String(error?.message ?? error) });
      }
    }
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  return { roots, skills, errors };
}

/** Public metadata only — the panel snapshot must not ship SKILL.md bodies. */
export function nativeSkillSummary(item) {
  return {
    name: item.name,
    dirName: item.dirName,
    description: item.description,
    version: item.version,
    origin: item.origin,
    sourcePath: item.sourcePath,
    modifiedAt: item.modifiedAt,
  };
}
