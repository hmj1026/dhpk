'use strict';

// OpenSpec unify-tree-fingerprint-algorithm task 4.1 and
// remove-legacy-tree-fingerprints task 4: the package generators write
// `tree-merkle-v1` values plus the `fingerprintAlgorithm` marker, and the
// verifiers require that marker (absent or unknown = fail closed with the
// version-boundary diagnostic). Oracles are computed here from the shared
// recipe over real files, never from the code under test.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const {
  TREE_FINGERPRINT_ALGORITHM,
  treeFingerprint,
  collectDirectoryEntries,
  versionBoundaryMessage,
} = require('../scripts/lib/content-fingerprint');
const agent = require('../scripts/lib/agent-plugin-package');


function tempDir(label) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `tree-surface-${label}-`)));
}

function withDir(label, callback) {
  const dir = tempDir(label);
  try { return callback(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function writeJson(file, value) { fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`); }

function fileEntries(directory) {
  return collectDirectoryEntries(directory, { skipBytecode: true }).filter((entry) => entry.type === 'file');
}

// A digest produced by the removed flat file-set recipe (fileSetFingerprintLocale)
// over tests/fixtures/content-fingerprint/adversarial, captured on 2026-11-02
// before the recipe was deleted. It stands for "a value from a removed recipe":
// under the tree marker it must read as drift.
const REMOVED_RECIPE_DIGEST = '5210043f319dc84e262ddee0a77724c368655b6c2601abd5b2246d5bc89a2c62';

// Independent oracle: the shared recipe over the files actually on disk.
function oracleTree(directory) { return treeFingerprint(fileEntries(directory)); }

// The one diagnostic every verifier raises for a missing or unknown marker.
const ABSENT_MARKER = versionBoundaryMessage('fingerprintAlgorithm', undefined);
const UNKNOWN_MARKER = versionBoundaryMessage('fingerprintAlgorithm', 'tree-merkle-v9');

// ---------------------------------------------------------------------------
// Agent Plugin (the AGY package holds only per-file sha256 values, row 17)
// ---------------------------------------------------------------------------

// The smallest Agent Plugin package the validator reads: one skill, its
// recorded tree value, and the recipe marker.
function writeAgentPackage(outDir) {
  const skillDir = path.join(outDir, 'skills', 'tdd-workflow');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: tdd-workflow\ndescription: Fixture skill.\n---\n# Fixture\n');
  writeJson(path.join(outDir, 'provenance.json'), { fingerprintAlgorithm: TREE_FINGERPRINT_ALGORITHM });
  writeJson(path.join(outDir, 'fingerprints.json'), { skills: { 'tdd-workflow': oracleTree(skillDir) } });
}

test('Agent Plugin: fingerprintDir computes the tree recipe and rejects any other algorithm', () => withDir('agent-dir', (out) => {
  writeAgentPackage(out);
  const skillDir = path.join(out, 'skills', 'tdd-workflow');
  assert.strictEqual(agent.fingerprintDir(skillDir), oracleTree(skillDir));
  assert.strictEqual(agent.fingerprintDir(skillDir, { algorithm: TREE_FINGERPRINT_ALGORITHM }), oracleTree(skillDir));
  assert.throws(() => agent.fingerprintDir(skillDir, { algorithm: 'tree-merkle-v9' }), (error) => error.message === UNKNOWN_MARKER);
  assert.throws(() => agent.fingerprintDir(skillDir, { algorithm: 'legacy' }), /0\.70\.0 accepts only records written by 0\.69\.x/);
}));

test('Agent Plugin: the validator selects the recipe from the marker, never both', () => withDir('agent-verify', (out) => {
  writeAgentPackage(out);
  const fingerprintErrors = () => agent.validateAgentPluginPackage(out).errors.filter((error) => /fingerprint/i.test(error));
  assert.deepStrictEqual(fingerprintErrors(), []);

  const provenancePath = path.join(out, 'provenance.json');
  const fingerprintsPath = path.join(out, 'fingerprints.json');
  const provenance = readJson(provenancePath);
  const fingerprints = readJson(fingerprintsPath);

  // Legacy values under the new marker are drift.
  writeJson(fingerprintsPath, { ...fingerprints, skills: { 'tdd-workflow': REMOVED_RECIPE_DIGEST } });
  assert.ok(fingerprintErrors().some((error) => /drifted/.test(error)), 'legacy value under the tree marker must be rejected');

  writeJson(provenancePath, { ...provenance, fingerprintAlgorithm: 'tree-merkle-v9' });
  assert.ok(fingerprintErrors().some((error) => error.includes(UNKNOWN_MARKER)));

  const { fingerprintAlgorithm: _removed, ...markerless } = provenance;
  writeJson(provenancePath, markerless);
  assert.ok(fingerprintErrors().some((error) => error.includes(ABSENT_MARKER)), 'a marker-less package fails closed');

  fs.rmSync(provenancePath);
  assert.ok(fingerprintErrors().some((error) => error.includes(ABSENT_MARKER)), 'a package without provenance.json fails closed');
}));

test('Agent Plugin: unparseable provenance.json fails closed as unreadable, not as an absent marker', () => withDir('agent-unreadable', (out) => {
  writeAgentPackage(out);
  fs.writeFileSync(path.join(out, 'provenance.json'), '{ not json');
  const errors = agent.validateAgentPluginPackage(out).errors.filter((error) => /provenance\.json/.test(error));
  assert.ok(errors.some((error) => error.includes('provenance.json is unreadable')), errors.join('; '));
  assert.ok(!errors.some((error) => error.includes(ABSENT_MARKER)), 'a parse error is not reported as an absent marker');
}));

run('tree-fingerprint-package-surfaces');
