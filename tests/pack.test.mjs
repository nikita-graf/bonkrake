import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { buildSkillZipBuffer, packSkillZip } from '../scripts/pack.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillDir = path.join(rootDir, 'skills', 'bonkrake');

test('packSkillZip creates a deterministic, valid ZIP with exact bonkrake/ entries', () => {
  const first = buildSkillZipBuffer();
  const second = buildSkillZipBuffer();
  assert.ok(first.equals(second), 'ZIP output should be deterministic');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bonkrake-pack-'));
  try {
    const zipPath = path.join(tmpDir, 'bonkrake.zip');
    const result = packSkillZip(zipPath);
    assert.equal(result.entriesCount, 7);
    assert.equal(result.bytes, first.length);

    const listOutput = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' });
    const entries = listOutput.trim().split(/\r?\n/);
    assert.deepEqual(entries, [
      'bonkrake/SKILL.md',
      'bonkrake/references/coop.md',
      'bonkrake/references/lidl.md',
      'bonkrake/references/migros.md',
      'bonkrake/scripts/dist/coop.js',
      'bonkrake/scripts/dist/lidl.js',
      'bonkrake/scripts/dist/migros.js'
    ]);

    execFileSync('unzip', ['-t', zipPath], { stdio: 'pipe' });

    const extractedSkillMd = execFileSync('unzip', ['-p', zipPath, 'bonkrake/SKILL.md']);
    assert.ok(extractedSkillMd.equals(fs.readFileSync(path.join(skillDir, 'SKILL.md'))));

    const extractedMigrosJs = execFileSync('unzip', ['-p', zipPath, 'bonkrake/scripts/dist/migros.js']);
    assert.ok(extractedMigrosJs.equals(fs.readFileSync(path.join(skillDir, 'scripts', 'dist', 'migros.js'))));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('release workflow builds, verifies, and publishes bonkrake.zip with write permission', () => {
  const releasePath = path.join(rootDir, '.github', 'workflows', 'release.yml');
  assert.ok(fs.existsSync(releasePath));
  const releaseYml = fs.readFileSync(releasePath, 'utf8');
  assert.match(releaseYml, /permissions:\s*\n\s*contents:\s*write/);
  assert.ok(releaseYml.includes('npm run check'));
  assert.ok(releaseYml.includes('npm run pack'));
  assert.ok(releaseYml.includes('dist/bonkrake.zip'));
});
