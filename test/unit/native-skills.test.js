import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseFrontmatter, nativeSkillRoots, scanNativeSkills } from '../../src/native-skills.js';

test('native-skills: frontmatter parser reads folded descriptions and quoted scalars', () => {
  const fm = parseFrontmatter(
    [
      '---',
      'name: demo-skill',
      'description: >-',
      '  A folded description',
      '  over two lines',
      'version: "1.4.2"',
      '---',
      '',
      '# Body',
    ].join('\n'),
  );
  assert.equal(fm.name, 'demo-skill');
  assert.equal(fm.description, 'A folded description over two lines');
  assert.equal(fm.version, '1.4.2');
  assert.deepEqual(parseFrontmatter('# no frontmatter'), {});
});

test('native-skills: roots come from DSH_HOME, profile dir and configured extras', () => {
  const roots = nativeSkillRoots({
    env: { DSH_HOME: 'C:/dsh', DSH_PROFILE_DIR: 'C:/dsh/profiles/desktop' },
    home: 'C:/home',
    cfg: { nativeSkills: { paths: ['~/extra-skills'] } },
  });
  assert.deepEqual(roots.map((root) => root.origin), ['dsh-home', 'profile', 'extra']);
  assert.equal(roots[0].path, path.resolve('C:/dsh/skills'));
  assert.equal(roots[2].path, path.resolve('C:/home/extra-skills'));
});

test('native-skills: scan dedupes by name and includes full content for import', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-native-scan-'));
  const a = path.join(tmp, 'skills', 'first');
  const b = path.join(tmp, 'skills', 'second');
  fs.mkdirSync(a, { recursive: true });
  fs.mkdirSync(b, { recursive: true });
  fs.writeFileSync(path.join(a, 'SKILL.md'), '---\nname: shared\nversion: 1.0.0\n---\n# A\n');
  fs.writeFileSync(path.join(b, 'SKILL.md'), '---\nname: shared\nversion: 9.9.9\n---\n# B\n');
  try {
    const result = scanNativeSkills({ env: { DSH_HOME: tmp }, home: tmp });
    assert.equal(result.skills.length, 1);
    assert.equal(result.skills[0].version, '1.0.0');
    assert.match(result.skills[0].content, /# A/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
