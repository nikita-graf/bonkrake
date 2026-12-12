import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillDir = path.join(rootDir, 'skills', 'bonkrake');

function collectFiles(dir, ext) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(abs, ext));
    else if (entry.name.endsWith(ext)) out.push(abs);
  }
  return out;
}

test('script modules contain no external origins, state-changing HTTP methods, or unsafe DOM sinks', () => {
  const jsFiles = collectFiles(path.join(skillDir, 'scripts'), '.js');
  assert.ok(jsFiles.length >= 7);

  for (const file of jsFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(rootDir, file);
    assert.ok(!/https?:\/\//i.test(src), `${rel} must not contain external http(s) URLs`);
    assert.ok(!/\b(POST|PUT|PATCH|DELETE)\b/.test(src), `${rel} must be read-only GET`);
    assert.ok(!/\beval\s*\(/.test(src), `${rel} must not use eval()`);
    assert.ok(!/new\s+Function\s*\(/.test(src), `${rel} must not use new Function()`);
    assert.ok(!/\.innerHTML\b/.test(src), `${rel} must not assign/read innerHTML`);
    assert.ok(!/\.outerHTML\b/.test(src), `${rel} must not assign/read outerHTML`);
    assert.ok(!/\bdocument\.write\s*\(/.test(src), `${rel} must not call document.write()`);
    assert.ok(!/new\s+RegExp\s*\(/.test(src), `${rel} must not construct dynamic RegExp`);
  }
});

test('adapter endpoints encode dynamic IDs and query parameters with encodeURIComponent', () => {
  const migros = fs.readFileSync(path.join(skillDir, 'scripts/adapters/migros.js'), 'utf8');
  assert.ok(migros.includes('encodeURIComponent(opts.from)'));
  assert.ok(migros.includes('encodeURIComponent(opts.to)'));
  assert.ok(migros.includes('encodeURIComponent(String(receipt.receiptId))'));

  const coop = fs.readFileSync(path.join(skillDir, 'scripts/adapters/coop.js'), 'utf8');
  assert.ok(coop.includes('encodeURIComponent(encBarcode)'));

  const lidl = fs.readFileSync(path.join(skillDir, 'scripts/adapters/lidl.js'), 'utf8');
  assert.ok(lidl.includes('encodeURIComponent(String(receipt.receiptId))'));
});

test('markdown docs enforce Boolean jwtToken check and forbid silent raw CSV exports', () => {
  const mdFiles = [
    path.join(skillDir, 'SKILL.md'),
    ...collectFiles(path.join(skillDir, 'references'), '.md')
  ];
  const combined = mdFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');

  assert.ok(!combined.includes('read_network_requests'));
  assert.ok(!combined.includes('login.supercard.ch/cas/oidc/authorize'));
  assert.ok(combined.includes('Boolean((await fetch('));
  assert.ok(combined.includes('never silently dump raw rows or write CSVs to the workspace'));
});

test('marketplace manifests, governance files, and CI workflow permissions are valid', () => {
  assert.ok(fs.existsSync(path.join(rootDir, 'LICENSE')));
  assert.ok(fs.existsSync(path.join(rootDir, 'SECURITY.md')));

  const packageJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(rootDir, '.claude-plugin/plugin.json'), 'utf8'));
  assert.equal(pluginJson.name, 'bonkrake');
  assert.equal(pluginJson.license, 'MIT');
  assert.ok(pluginJson.version);
  assert.equal(packageJson.version, pluginJson.version);

  const marketJson = JSON.parse(fs.readFileSync(path.join(rootDir, '.claude-plugin/marketplace.json'), 'utf8'));
  assert.ok(marketJson.$schema);
  assert.equal(marketJson.plugins[0].version, pluginJson.version);

  const ci = fs.readFileSync(path.join(rootDir, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /permissions:\s*\n\s*contents:\s*read/);
});
