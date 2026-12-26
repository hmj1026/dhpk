'use strict';

// The consumer gate verifies a receipt only by tree-merkle-v1 (OpenSpec
// remove-legacy-tree-fingerprints, consumer-post-install-validation delta).
// Receipts here are built by hand with an independent tree-merkle-v1 oracle; the
// frozen previous-installer receipt serves as the marker-less fixture.

const crypto = require('node:crypto');
const fs = require('node:fs');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const path = require('node:path');
const {
  discoverCodexSurfaces,
  fingerprintDir,
  fingerprintPath,
} = require('../scripts/lib/codex-discovery');

const FIXTURE = path.join(__dirname, 'fixtures', 'tree-fingerprint', 'installer');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const tempDir = (label) => fs.realpathSync(makeTempDir(`dhpk-gatealg-${label}-`));
const leafDigest = (file) => crypto.createHash('sha256').update('file\0').update(fs.readFileSync(file)).digest('hex');

// `tree-merkle-v1` of a directory without links or empty directories, written
// independently of the library function.
function treeDigest(directory) {
  const digest = crypto.createHash('sha256').update('directory\0');
  for (const name of fs.readdirSync(directory).sort()) {
    const child = path.join(directory, name);
    const value = fs.statSync(child).isDirectory() ? treeDigest(child) : leafDigest(child);
    digest.update(name).update('\0').update(value).update('\0');
  }
  return digest.digest('hex');
}

function minimalPlugin() {
  const plugin = tempDir('plugin');
  fs.mkdirSync(path.join(plugin, 'manifests'), { recursive: true });
  writeJson(path.join(plugin, 'manifests', 'distribution-inventory.json'), {
    skills: [{
      id: 'sample', name: 'sample-skill', path: 'skills/sample-skill', legacy_names: [],
      lifecycle: 'promoted', surfaces: ['codex-sync'],
    }],
    supporting_assets: [],
  });
  return plugin;
}

function projectRoot() {
  const project = tempDir('project');
  fs.mkdirSync(path.join(project, '.git'));
  return project;
}

function installedProject() {
  const project = projectRoot();
  const codex = path.join(project, '.codex');
  fs.cpSync(path.join(FIXTURE, 'destination'), codex, { recursive: true });
  const receiptPath = path.join(codex, '.dhpk-installed.json');
  writeJson(receiptPath, {
    schema_version: 3,
    plugin_version: '0.0.0',
    fingerprint_algorithm: 'tree-merkle-v1',
    managed_entries: {
      skills: { 'sample-skill': { destination_fingerprint: treeDigest(path.join(codex, 'skills', 'sample-skill')) } },
      agents: {},
      supporting_assets: {},
    },
  });
  return { project, plugin: minimalPlugin(), receiptPath };
}

// A project a pre-0.69 installer left behind: no fingerprint_algorithm.
function legacyProject() {
  const project = projectRoot();
  const codex = path.join(project, '.codex');
  fs.cpSync(path.join(FIXTURE, 'destination'), codex, { recursive: true });
  const receiptPath = path.join(codex, '.dhpk-installed.json');
  fs.copyFileSync(path.join(FIXTURE, 'legacy-receipt.json'), receiptPath);
  return { project, plugin: minimalPlugin(), receiptPath };
}

function projectEntries({ project, plugin }) {
  const emptyNative = path.join(plugin, 'dist', 'plugin');
  const { project: entries } = discoverCodexSurfaces({ root: plugin, project, version: '0.0.0', nativeRoot: emptyNative });
  return entries;
}

const skillOf = (entries) => entries.find((entry) => entry.kind === 'skills' && entry.id === 'sample-skill');
const editSkill = (project) => fs.appendFileSync(path.join(project, '.codex', 'skills', 'sample-skill', 'references', 'notes.md'), 'edited\n');

test('a receipt naming tree-merkle-v1 verifies every unchanged entry', () => {
  const installed = installedProject();
  const entries = projectEntries(installed);
  assert.ok(skillOf(entries), 'the nested skill directory is discovered');
  for (const entry of entries) {
    assert.strictEqual(entry.fingerprintError, undefined, `${entry.kind}/${entry.id}`);
    assert.strictEqual(entry.owned, true, `${entry.kind}/${entry.id}`);
  }
});

test('an edited destination fails ownership under the tree recipe', () => {
  const prepared = installedProject();
  editSkill(prepared.project);
  assert.strictEqual(skillOf(projectEntries(prepared)).owned, false);
});

test('a marker-less receipt is a failed fingerprint check naming the field and the 0.70.0 boundary', () => {
  const legacy = legacyProject();
  assert.ok(!('fingerprint_algorithm' in readJson(legacy.receiptPath)));
  const entries = projectEntries(legacy);
  assert.ok(skillOf(entries));
  for (const entry of entries) {
    assert.match(entry.fingerprintError, /fingerprint_algorithm.*absent.*0\.70\.0/, `${entry.kind}/${entry.id}`);
    assert.strictEqual(entry.owned, false, `${entry.kind}/${entry.id}`);
  }
});

test('an unknown algorithm in the receipt is a failed fingerprint check naming the field and value', () => {
  const prepared = installedProject();
  const receipt = readJson(prepared.receiptPath);
  receipt.fingerprint_algorithm = 'tree-merkle-v9';
  writeJson(prepared.receiptPath, receipt);
  const entries = projectEntries(prepared);
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    assert.match(entry.fingerprintError, /fingerprint_algorithm.*tree-merkle-v9/, `${entry.kind}/${entry.id}`);
    assert.strictEqual(entry.owned, false);
  }
});

test('an entry-level legacy marker in a tree-merkle-v1 receipt fails that entry', () => {
  const prepared = installedProject();
  const receipt = readJson(prepared.receiptPath);
  receipt.managed_entries.skills['sample-skill'].fingerprint_algorithm = 'legacy';
  writeJson(prepared.receiptPath, receipt);
  const entries = projectEntries(prepared);
  const skill = skillOf(entries);
  assert.match(skill.fingerprintError, /fingerprint_algorithm.*"legacy"/);
  assert.strictEqual(skill.owned, false);
});

function nativePackage(provenance) {
  const nativeRoot = tempDir('native');
  fs.cpSync(path.join(FIXTURE, 'destination', 'skills'), path.join(nativeRoot, 'skills'), { recursive: true });
  if (provenance) writeJson(path.join(nativeRoot, 'provenance.json'), provenance);
  return nativeRoot;
}

function nativeEntries(nativeRoot) {
  const plugin = minimalPlugin();
  const project = projectRoot();
  return discoverCodexSurfaces({ root: plugin, project, version: '0.0.0', nativeRoot }).native;
}

test('a native package without provenance.json is a failed fingerprint check naming the field', () => {
  const entries = nativeEntries(nativePackage(null));
  assert.ok(entries.length > 0);
  for (const entry of entries) assert.match(entry.fingerprintError, /fingerprintAlgorithm.*absent.*0\.70\.0/);
});

test('a native package whose provenance lacks fingerprintAlgorithm fails naming the field', () => {
  const entries = nativeEntries(nativePackage({ packageVersion: '0.0.0' }));
  assert.ok(entries.length > 0);
  for (const entry of entries) assert.match(entry.fingerprintError, /fingerprintAlgorithm.*absent/);
});

test('a native package naming an unknown fingerprintAlgorithm fails naming field and value', () => {
  const entries = nativeEntries(nativePackage({ fingerprintAlgorithm: 'tree-merkle-v9' }));
  assert.ok(entries.length > 0);
  for (const entry of entries) assert.match(entry.fingerprintError, /fingerprintAlgorithm.*tree-merkle-v9/);
});

test('a project without any receipt is not a fingerprint failure', () => {
  const project = projectRoot();
  fs.cpSync(path.join(FIXTURE, 'destination'), path.join(project, '.codex'), { recursive: true });
  const entries = projectEntries({ project, plugin: minimalPlugin() });
  assert.ok(entries.length > 0);
  for (const entry of entries) assert.strictEqual(entry.fingerprintError, undefined);
});

test('fingerprintPath follows a symlinked file inside the approved roots', () => {
  const dir = tempDir('link');
  const source = path.join(dir, 'source.md');
  const link = path.join(dir, 'link.md');
  fs.writeFileSync(source, 'resource\n');
  fs.symlinkSync(source, link);
  const value = fingerprintPath(link, { allowedRoots: [dir], algorithm: 'tree-merkle-v1' });
  assert.strictEqual(value, leafDigest(source));
});

test('fingerprintPath defaults to the tree recipe and agrees with fingerprintDir and project skill discovery', () => {
  const project = projectRoot();
  const dir = path.join(project, '.codex', 'skills', 'sample-skill');
  fs.mkdirSync(path.join(dir, 'a', 'empty'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a', 'x.md'), 'x');
  fs.writeFileSync(path.join(dir, 'b.md'), 'b');
  const options = { allowedRoots: [dir] };
  const viaDefault = fingerprintPath(dir, options);
  assert.strictEqual(fingerprintPath(dir, { ...options, algorithm: 'tree-merkle-v1' }), viaDefault);
  assert.strictEqual(skillOf(projectEntries({ project, plugin: minimalPlugin() })).fingerprint, viaDefault);
  assert.strictEqual(fingerprintDir(dir), viaDefault);
});

test('fingerprintPath rejects a legacy or unknown algorithm with the version-boundary diagnostic', () => {
  const dir = tempDir('reject');
  fs.writeFileSync(path.join(dir, 'b.md'), 'b');
  for (const algorithm of ['legacy', 'nope']) {
    assert.throws(
      () => fingerprintPath(dir, { allowedRoots: [dir], algorithm }),
      new RegExp(`'algorithm'.*"${algorithm}".*0\\.70\\.0`),
      algorithm,
    );
  }
});

test('a single-file identity digest keeps sha256("file\\0" + bytes), the tree-merkle-v1 leaf', () => {
  const dir = tempDir('identity');
  const file = path.join(dir, 'hello.txt');
  fs.writeFileSync(file, 'hello\n');
  // Pinned literal: printf 'file\0hello\n' | sha256sum, captured before hashNode was removed.
  const pinned = 'e9eccd80570fc6ff6c0f1a32492ca695b0cef8cd1937cd12bee7db8db5e81052';
  assert.strictEqual(fingerprintPath(file, { allowedRoots: [dir] }), pinned);
});

run('consumer-gate-fingerprint-algorithm');
