/**
 * The plugin's own version, read from its manifest once.
 *
 * The version appeared as a literal in two places (the apply audit row and the
 * settings-page snapshot) and both drifted behind the manifest. Reading the
 * manifest keeps them honest across a release.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FALLBACK = '0.0.0';

let cached = null;

/** This package's version, or `0.0.0` when the manifest cannot be read. */
export function pluginVersion() {
  if (cached !== null) return cached;
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const raw = readFileSync(join(here, '..', 'package.json'), 'utf8');
    const parsed = JSON.parse(raw);
    cached = typeof parsed.version === 'string' && parsed.version ? parsed.version : FALLBACK;
  } catch {
    cached = FALLBACK;
  }
  return cached;
}
