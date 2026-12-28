'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { makeTempDir } = require('./_lib/temp-dir');
const { check } = require('./_lib/property');
const { loadVectors, materialize } = require('./_lib/tree-vectors');
const agent = require('../scripts/lib/agent-plugin-package');
const { fingerprintDir: agentFingerprintDir } = require('../scripts/lib/agent-plugin-package');
const fingerprint = require('../scripts/lib/content-fingerprint');
const {
  fingerprintPath: cursorFingerprintPath,
  treeFingerprint,
  fingerprintPath,
  TREE_FINGERPRINT_ALGORITHM,
  collectDirectoryEntries,
  versionBoundaryMessage,
} = require('../scripts/lib/content-fingerprint');
const receipts = require('../scripts/lib/harness-receipt');
const { packageFingerprints } = require('../scripts/lib/release-artifact-manifest');
const { buildDispatchProjection } = require('../scripts/lib/dispatch-projection');

// --- content fingerprint adoption ---

// Adoption of scripts/lib/content-fingerprint.js by the package generators
// (OpenSpec consolidate-content-fingerprints, tasks 3.3-3.6). The expected
// values are literals captured from the pre-consolidation implementations, so
// they do not depend on the code under test.

const ROOT = path.resolve(__dirname, '..');
const ADVERSARIAL = path.join(__dirname, 'fixtures', 'content-fingerprint', 'adversarial');

// Old writers (nativeSkillFingerprint / fingerprintProjectedFiles): flat sort of
// destination paths, so `a.txt` precedes `a/inner.txt`.
const OLD_WRITER = Object.freeze({
  agent: '5210043f319dc84e262ddee0a77724c368655b6c2601abd5b2246d5bc89a2c62',
});

// Old disk verifiers (fingerprintDir): per-directory sort, so `a/inner.txt`
// precedes `a.txt`. They disagreed with the writers on this tree.
const OLD_VERIFIER = Object.freeze({
  agent: '923bb5c74d70436ee00b69e799cca24a94023420f3818b69561b81feadbd3867',
});

// Old Cursor disk Merkle; the Cursor writer and verifier already agreed.
const OLD_CURSOR = Object.freeze({
  root: '1d56ef053ae0ecc36759c3da399c0e5045a1e6767d050be8072de253ed72650d',
  emptyDirectory: '4b66bf93b3932a9539880b2421e35019af9daf84363a0246280ffcac173b2678',
});

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `content-fingerprint-adoption-${label}-`));
}

function buildAdversarialTree() {
  const dir = tempDir('adversarial');
  fs.cpSync(ADVERSARIAL, dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'empty'));
  fs.mkdirSync(path.join(dir, '__pycache__'));
  fs.writeFileSync(path.join(dir, '__pycache__', 'x.pyc'), 'pyc');
  fs.writeFileSync(path.join(dir, 'skip.pyc'), 'pyc2');
  return dir;
}

test('old writer and old verifier disagreed on the prefix-colliding tree', () => {
  assert.notStrictEqual(OLD_WRITER.agent, OLD_VERIFIER.agent);
});

// tree-merkle-v1 digest of the adversarial tree (OpenSpec
// remove-legacy-tree-fingerprints): every surface verifier now computes it.
const TREE_ROOT = '7cd0eb904f97b8f1fb8739c89f8a769b1e5cc23c7eb53270d7aca42b451aa283';

test('Agent fingerprintDir returns the tree-merkle-v1 value on the prefix-colliding tree, not an old recipe value', () => {
  const dir = buildAdversarialTree();
  try {
    assert.strictEqual(agentFingerprintDir(dir), TREE_ROOT);
    assert.notStrictEqual(agentFingerprintDir(dir), OLD_WRITER.agent);
    assert.notStrictEqual(agentFingerprintDir(dir), OLD_VERIFIER.agent);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Cursor fingerprintPath returns the tree-merkle-v1 value; an empty directory equals the empty tree and a missing path is empty', () => {
  const dir = buildAdversarialTree();
  try {
    assert.strictEqual(cursorFingerprintPath(dir), TREE_ROOT);
    assert.notStrictEqual(cursorFingerprintPath(dir), OLD_CURSOR.root);
    assert.strictEqual(cursorFingerprintPath(path.join(dir, 'empty')), treeFingerprint([]));
    assert.strictEqual(cursorFingerprintPath(path.join(dir, 'empty')), OLD_CURSOR.emptyDirectory, 'the empty tree digest is unchanged');
    assert.strictEqual(cursorFingerprintPath(path.join(dir, 'missing')), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- content fingerprint adoption release ---

// Adoption checks for the release, dispatch, and traversal-budget call sites
// that moved onto scripts/lib/content-fingerprint.js. Oracles are the removed
// local implementations, restated here so the moved output stays pinned.

// Removed release-artifact-manifest.js implementation, verbatim recipe.
function legacyCanonical(value) {
  if (Array.isArray(value)) return value.map(legacyCanonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, legacyCanonical(value[key])]));
}

function legacyPackageFingerprints(root) {
  const content = crypto.createHash('sha256');
  const modes = crypto.createHash('sha256');
  const walk = (directory, relative) => {
    const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue;
      const absolute = path.join(directory, entry.name);
      const rel = path.posix.join(relative, entry.name);
      const stat = fs.lstatSync(absolute);
      if (stat.isDirectory()) { walk(absolute, rel); continue; }
      content.update(rel); content.update('\0'); content.update(fs.readFileSync(absolute));
      modes.update(rel); modes.update('\0'); modes.update(String(stat.mode & 0o7777)); modes.update('\0');
    }
  };
  walk(root, '');
  const contentFingerprint = `sha256:${content.digest('hex')}`;
  const modeFingerprint = `sha256:${modes.digest('hex')}`;
  const artifactFingerprint = `sha256:${crypto.createHash('sha256')
    .update(JSON.stringify(legacyCanonical({ contentFingerprint, modeFingerprint }))).digest('hex')}`;
  return { contentFingerprint, modeFingerprint, artifactFingerprint };
}

test('release packageFingerprints matches the removed walker on the adversarial tree and a real package', () => {
  for (const root of [ADVERSARIAL, path.join(ROOT, 'dist', 'plugin')]) {
    assert.deepStrictEqual(packageFingerprints(root), legacyPackageFingerprints(root));
  }
});

test('release packageFingerprints still reports a symlink as an error', () => {
  const dir = tempDir('symlink');
  try {
    fs.writeFileSync(path.join(dir, 'real.txt'), 'x');
    fs.symlinkSync('real.txt', path.join(dir, 'link.txt'));
    assert.throws(() => packageFingerprints(dir), /symlink/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('projection fingerprint equals the dispatch-contract digest recipe', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'dispatch-contract.js'), 'utf8');
  const body = source.match(/function digest\(value\) \{\n([\s\S]*?)\n\}/);
  assert.ok(body, 'dispatch-contract.js must keep its local digest(value)');
  const contractDigest = new Function('crypto', `return function digest(value) {\n${body[1]}\n};`)(crypto);
  for (const value of [['a.js', 'b.js'], [], { z: 1, a: ['é', '\u{1F600}'] }, 'text']) {
    assert.strictEqual(contractDigest(value), fingerprint.sha256Hex(JSON.stringify(value)));
  }
  const projection = buildDispatchProjection({
    surface: 'cursor-plugin',
    catalog: require('../manifests/provider-model-catalog.json'),
    hostProfiles: require('../manifests/host-profiles.json'),
  });
  const { fingerprint: recorded, ...rest } = projection;
  assert.strictEqual(recorded, contractDigest(rest));
});

test('fingerprintDirectory has no default traversal budget for very large trees', () => {
  const dir = tempDir('large');
  try {
    const bulk = path.join(dir, 'bulk');
    fs.mkdirSync(bulk);
    for (let index = 0; index < 20001; index += 1) fs.writeFileSync(path.join(bulk, `f${index}`), '');
    let deep = path.join(dir, 'deep');
    for (let index = 0; index < 66; index += 1) deep = path.join(deep, 'd');
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, 'leaf.txt'), 'leaf');
    const first = receipts.fingerprintDirectory(dir);
    assert.match(first, /^sha256:[a-f0-9]{64}$/);
    assert.strictEqual(receipts.fingerprintDirectory(dir), first);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an explicit traversal budget still bounds collectDirectoryEntries', () => {
  const dir = tempDir('budget');
  try {
    fs.writeFileSync(path.join(dir, 'a'), '1');
    fs.writeFileSync(path.join(dir, 'b'), '2');
    const { createTraversalBudget } = require('../scripts/lib/bounded-filesystem');
    assert.throws(
      () => fingerprint.collectDirectoryEntries(dir, { budget: createTraversalBudget({ maxFiles: 1 }) }),
      /maximum fingerprint file count/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('standalone publication verifier digests equal the shared module on the same vectors', () => {
  const verifier = require('../scripts/release/verify-publication-bundle');
  const vectors = [
    { b: 2, a: { z: [3, { y: 1, x: 2 }], m: null }, c: 'plain' },
    [{ b: 1, a: 2 }, [{ d: 4, c: 3 }]],
    { 'é': '\u00e9', emoji: '\u{1F600}', 'key \u4e2d': ['\u4e2d\u6587'] },
    'scalar',
    {},
  ];
  for (const value of vectors) {
    assert.strictEqual(verifier.digestJson(value), fingerprint.canonicalJsonSha256Prefixed(value));
    assert.strictEqual(
      verifier.digestJson(value),
      `sha256:${fingerprint.sha256Hex(Buffer.from(fingerprint.canonicalJson(value), 'utf8'))}`,
    );
  }
  for (const bytes of [Buffer.alloc(0), Buffer.from([0x80, 0xff, 0x00]), Buffer.from('\u4e2d\u6587 \u{1F600}')]) {
    assert.strictEqual(verifier.digestBytes(bytes), `sha256:${fingerprint.sha256Hex(bytes)}`);
  }
});

// --- content fingerprint legacy removal ---

// OpenSpec remove-legacy-tree-fingerprints task 2.1 (REQ-1, REQ-5). RED until
// the wave that deletes the legacy recipes and tightens the algorithm gates
// lands: the removed names are not exported, and a persisted record without the
// `tree-merkle-v1` marker fails closed with the version-boundary diagnostic.
//
// requireTreeMerkle names the field it is given in the diagnostic.

const REMOVED_NAMES = [
  'fileSetFingerprintCodeUnit',
  'fileSetFingerprintLocale',
  'fileSetFingerprintTerminated',
  'merkleFingerprint',
  'buildMerkleTree',
  'fileSetDigest',
  'LEGACY_FINGERPRINT_ALGORITHM',
];

for (const name of REMOVED_NAMES) {
  test(`${name} is not exported`, () => {
    assert.ok(!Object.hasOwn(fingerprint, name), `${name} must be removed from the module exports`);
  });
}

// buildMerkleTree and fileSetDigest are module-internal today, so the export
// check alone cannot fail for them; scan the source for any definition.
test('the module source defines none of the removed recipes', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'content-fingerprint.js'), 'utf8');
  for (const name of REMOVED_NAMES) {
    assert.ok(!new RegExp(`(function\\s+|const\\s+)${name}\\b`).test(source), `${name} must not be defined`);
  }
});

test('the remaining tree exports are untouched', () => {
  assert.strictEqual(typeof fingerprint.treeFingerprint, 'function');
  assert.strictEqual(fingerprint.TREE_FINGERPRINT_ALGORITHM, 'tree-merkle-v1');
});

test('requireTreeMerkle accepts exactly tree-merkle-v1', () => {
  assert.strictEqual(fingerprint.requireTreeMerkle('tree-merkle-v1', 'algorithm'), 'tree-merkle-v1');
});

for (const bad of [undefined, 'legacy', null, '', 'tree-merkle-v2', 0, false]) {
  test(`requireTreeMerkle(${JSON.stringify(bad) ?? 'undefined'}) throws the version-boundary diagnostic naming the field`, () => {
    for (const field of ['algorithm', 'fingerprint_algorithm']) {
      assert.throws(
        () => fingerprint.requireTreeMerkle(bad, field),
        (error) => error instanceof Error && error.message === fingerprint.versionBoundaryMessage(field, bad),
      );
    }
  });
}

// --- property fingerprint ---

function tree(int, index) {
  return Array.from({ length: index === 0 ? 0 : 1 + int(8) }, (_, i) => ({
    name: 'dir/'.repeat(int(4)) + i,
    bytes: Array.from({ length: int(32) }, () => int(256)),
  }));
}

test('copy preserves the fingerprint and changing one byte breaks it', () => {
  check('tree', 40, tree, files => {
    const root = makeTempDir('dhpk-property-');
    const source = path.join(root, 'source');
    const copy = path.join(root, 'copy');
    fs.mkdirSync(source);
    for (const { name, bytes } of files) {
      const file = path.join(source, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(bytes));
    }
    fs.cpSync(source, copy, { recursive: true });
    const digest = fingerprintPath(source);
    assert.strictEqual(fingerprintPath(copy), digest);
    const target = files.find(file => file.bytes.length);
    if (target) {
      const [first, ...rest] = target.bytes;
      fs.writeFileSync(path.join(copy, target.name), Buffer.from([first ^ 1, ...rest]));
    } else {
      // Empty trees have no existing byte to flip.
      fs.appendFileSync(path.join(copy, files[0]?.name ?? 'empty'), Buffer.from([1]));
    }
    assert.notStrictEqual(fingerprintPath(copy), digest);
  }, files => files.map((_, i) => files.filter((file, j) => i !== j)));
});

// --- tree fingerprint vectors ---

// Node side of the cross-language vectors for `tree-merkle-v1`
// (tests/fixtures/tree-fingerprint-vectors.json). The Codex/Cursor installer
// fingerprints through this library, so these digests are its contract too.

const fixture = loadVectors();

function nodeDigest(vector, root) {
  return fingerprint.treeFingerprint(fingerprint.collectDirectoryEntries(root, {
    symlinks: vector.policy.links,
    skipBytecode: vector.policy.skipBytecode,
  }));
}

test('the fixture names the shared algorithm and covers the required trees', () => {
  assert.strictEqual(fixture.algorithm, fingerprint.TREE_FINGERPRINT_ALGORITHM);
  const names = fixture.vectors.map((vector) => vector.name);
  for (const required of ['empty-root', 'nested', 'prefix-collision-file-beside-directory',
    'supplementary-sorts-before-private-use-and-replacement', 'link-node',
    'empty-file-and-binary-bytes', 'empty-directory-does-not-contribute',
    'link-refused-by-the-default-walk']) {
    assert.ok(names.includes(required), `missing vector ${required}`);
  }
});

for (const vector of fixture.vectors) {
  test(`node reproduces vector ${vector.name} from a tree on disk`, () => {
    const root = materialize(vector);
    try {
      if (vector.expectError) {
        assert.throws(() => nodeDigest(vector, root), new RegExp(vector.expectError.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        return;
      }
      assert.strictEqual(nodeDigest(vector, root), vector.digest);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('vectors with the same logical files share one digest regardless of empty directories', () => {
  const byName = Object.fromEntries(fixture.vectors.map((vector) => [vector.name, vector.digest]));
  assert.strictEqual(byName['empty-directory-does-not-contribute'], byName['nested-only-empty-directories-do-not-contribute']);
  assert.notStrictEqual(byName['bytecode-skipped'], byName['bytecode-kept-by-the-complete-view']);
  assert.notStrictEqual(byName['prefix-collision-file-beside-directory'], byName['prefix-collision-swapped']);
});

// --- tree fingerprint package surfaces ---

// OpenSpec unify-tree-fingerprint-algorithm task 4.1 and
// remove-legacy-tree-fingerprints task 4: the package generators write
// `tree-merkle-v1` values plus the `fingerprintAlgorithm` marker, and the
// verifiers require that marker (absent or unknown = fail closed with the
// version-boundary diagnostic). Oracles are computed here from the shared
// recipe over real files, never from the code under test.

function tempDirPackageSurfaces(label) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `tree-surface-${label}-`)));
}

function withDir(label, callback) {
  const dir = tempDirPackageSurfaces(label);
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

run('content-fingerprint-adoption');
