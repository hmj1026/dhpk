'use strict';

// Codex native discovery reads the Portable Core package (dist/plugin) since
// ADR-0045 retired plugins/dhpk: its provenance must be valid for the built
// tree and invalid once a packaged file changes.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { exportPortableCore } = require('../scripts/lib/portable-core-export');
const { discoverCodexSurfaces } = require('../scripts/release/consumer-gate');

const ROOT = path.join(__dirname, '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const TEMPS = [];
process.on('exit', () => TEMPS.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function fixture() {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-portable-core-discovery-'));
  TEMPS.push(tmp);
  const nativeRoot = path.join(tmp, 'plugin');
  fs.cpSync(exportPortableCore(), nativeRoot, { recursive: true });
  const project = path.join(tmp, 'project');
  fs.mkdirSync(project);
  return { nativeRoot, project };
}

function nativeEntries({ nativeRoot, project }) {
  return discoverCodexSurfaces({ root: ROOT, project, version: VERSION, nativeRoot }).native;
}

test('the built Portable Core package has valid, current native provenance', () => {
  const entries = nativeEntries(fixture());
  assert.ok(entries.length > 0, 'native discovery must list the packaged skills');
  for (const entry of entries) {
    assert.strictEqual(entry.surface, 'native-experimental');
    assert.strictEqual(entry.provenance.valid, true, `${entry.id} provenance must be valid`);
    assert.strictEqual(entry.provenance.current, true, `${entry.id} provenance must be current`);
  }
});

test('a changed packaged file makes the Portable Core provenance invalid', () => {
  const paths = fixture();
  const skill = fs.readdirSync(path.join(paths.nativeRoot, 'skills')).sort()[0];
  fs.appendFileSync(path.join(paths.nativeRoot, 'skills', skill, 'SKILL.md'), '\ntampered\n');
  for (const entry of nativeEntries(paths)) {
    assert.strictEqual(entry.provenance.valid, false, `${entry.id} provenance must be invalid`);
  }
});

test('a version mismatch makes the Portable Core provenance stale', () => {
  const paths = fixture();
  const entries = discoverCodexSurfaces({ root: ROOT, project: paths.project, version: '0.0.0-other', nativeRoot: paths.nativeRoot }).native;
  for (const entry of entries) assert.strictEqual(entry.provenance.current, false, `${entry.id} must not be current`);
});

run('consumer-gate-portable-core-discovery');
