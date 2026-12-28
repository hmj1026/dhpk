'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { loadPrivateFunction } = require('./_lib/private-function');
const fingerprint = require('../scripts/lib/content-fingerprint');
const {
  collectDirectoryEntries,
  directoryEntriesFingerprint,
  fingerprintPath,
  treeFingerprint,
} = require('../scripts/lib/content-fingerprint');
const receipts = require('../scripts/lib/harness-receipt');
const { fingerprintPath: gateFingerprintPath } = require('../scripts/lib/codex-discovery');
const { packageFingerprints } = require('../scripts/lib/release-artifact-manifest');
const marketplace = require('../scripts/ci/gen-claude-marketplace-package');
const agentsSkills = require('../scripts/lib/agents-skills-package');
const publisher = require('../scripts/lib/project-agent-projection-publisher');

// Characterization of every persisted-digest algorithm owned by
// scripts/lib/content-fingerprint.js. Expected values are golden vectors that
// were computed by the pre-consolidation implementations (or taken from the
// checked-in plugins/* packages), so a regression in the shared module is
// caught against an oracle that does not use the module itself.

const ROOT = path.resolve(__dirname, '..');
// 原 fixture 的 B.txt 與 b.txt 在大小寫不敏感檔案系統衝突，磁碟路徑改為獨立名稱。
const ADVERSARIAL = path.join(__dirname, 'fixtures', 'content-fingerprint', 'adversarial');

function readJson(relative) {
  return JSON.parse(fs.readFileSync(path.resolve(ROOT, relative), 'utf8'));
}

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `content-fingerprint-${label}-`));
}

// The checked-in fixture holds plain files only. Git cannot store empty
// directories, bytecode (ignored), or non-default modes, so those are added to
// a throwaway copy.
function buildAdversarialTree() {
  const dir = tempDir('adversarial');
  fs.cpSync(ADVERSARIAL, dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'empty'));
  fs.mkdirSync(path.join(dir, '__pycache__'));
  fs.writeFileSync(path.join(dir, '__pycache__', 'x.pyc'), 'pyc');
  fs.writeFileSync(path.join(dir, 'skip.pyc'), 'pyc2');
  for (const file of ['a.txt', 'a/inner.txt', 'upper-B.txt', 'b.txt', 'sub/Z.txt', 'sub/a.txt', 'sub/binary.bin']) {
    fs.chmodSync(path.join(dir, file), 0o644);
  }
  fs.chmodSync(path.join(dir, 'b.txt'), 0o755);
  return dir;
}

function filesOnly(entries) {
  return entries.filter((entry) => entry.type === 'file');
}

// ---------------------------------------------------------------------------
// Pure byte and JSON recipes
// ---------------------------------------------------------------------------

test('sha256Hex matches the published SHA-256 vectors for strings and bytes', () => {
  assert.strictEqual(fingerprint.sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.strictEqual(fingerprint.sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.strictEqual(fingerprint.sha256Hex(Buffer.from([0x80])), '76be8b528d0075f7aae98d6fa57a6d3c83ae480a8469e668d7b0af968995ac71');
});

test('sha256Hex encodes strings as UTF-8 and distinguishes raw bytes', () => {
  const expected = '4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c';
  assert.strictEqual(fingerprint.sha256Hex('é'), expected);
  assert.strictEqual(fingerprint.sha256Hex(Buffer.from('é', 'utf8')), expected);
  assert.notStrictEqual(fingerprint.sha256Hex(Buffer.from([0x80])), fingerprint.sha256Hex(Buffer.from([0x81])));
});

test('canonicalJson sorts object keys deeply and keeps array order', () => {
  assert.strictEqual(fingerprint.canonicalJson({ b: 2, a: 1 }), '{"a":1,"b":2}');
  assert.strictEqual(
    fingerprint.canonicalJson({ z: [{ y: 1, x: [3, { b: 1, a: 2 }] }], a: null, 'é': '€', u: undefined }),
    '{"a":null,"z":[{"x":[3,{"a":2,"b":1}],"y":1}],"é":"€"}',
  );
});

test('canonicalJsonSha256Prefixed prefixes the digest of the canonical JSON', () => {
  assert.strictEqual(
    fingerprint.canonicalJsonSha256Prefixed({ b: 2, a: 1 }),
    'sha256:43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777',
  );
  assert.strictEqual(
    fingerprint.canonicalJsonSha256Prefixed({ z: [{ y: 1, x: [3, { b: 1, a: 2 }] }], a: null, 'é': '€' }),
    'sha256:1c96ed4ef013ffdb4ca23a0cf9ab1400c1f74d8dffab1e325420c889153ce124',
  );
});

// ---------------------------------------------------------------------------
// Inventory digests
// ---------------------------------------------------------------------------

test('supporting-asset canonical and projection digests are digests of the file bytes', () => {
  const inventory = readJson('manifests/distribution-inventory.json');
  const pairs = inventory.supporting_assets.filter((asset) => asset.canonical_digest);
  assert.ok(pairs.length >= 14, 'expected the checked-in supporting-asset digest pairs');
  for (const asset of pairs) {
    const canonical = fs.readFileSync(path.join(ROOT, asset.canonical_source));
    const projection = fs.readFileSync(path.join(ROOT, asset.source));
    assert.strictEqual(fingerprint.sha256Hex(canonical), asset.canonical_digest, `canonical digest: ${asset.id}`);
    assert.strictEqual(fingerprint.sha256Hex(projection), asset.projection_digest, `projection digest: ${asset.id}`);
    // Hashing the decoded string equals hashing the bytes only for valid UTF-8
    // (design D3); every tracked policy file must stay valid UTF-8.
    for (const bytes of [canonical, projection]) {
      assert.ok(Buffer.from(bytes.toString('utf8')).equals(bytes), `invalid UTF-8: ${asset.id}`);
    }
  }
});

// ---------------------------------------------------------------------------
// Synthetic and adversarial trees
// ---------------------------------------------------------------------------

// Legacy writer and verifier values describe the original case-distinct tree.
// The portable Merkle, package, and receipt values are independently calculated.
// The VERIFIER values are recorded as data: the old
// disk walkers sort per directory, so they disagree with the writers when a
// file name and a directory name collide on a prefix (a.txt beside a/).
const ADVERSARIAL_WRITER = Object.freeze({
  codeUnit: 'bccb2fd5c913a88ec051b2742f7f923a21c17d091cdf15e38af6a5c7229b406f',
  locale: '5210043f319dc84e262ddee0a77724c368655b6c2601abd5b2246d5bc89a2c62',
  terminatedCodeUnitOrder: 'dff9ebb5c84a93fdc945861a921f607ab6b9888c71d883611a0ec73800f785c2',
  merkleFilesOnlyRoot: '7cd0eb904f97b8f1fb8739c89f8a769b1e5cc23c7eb53270d7aca42b451aa283',
  merkleSub: 'a92dd0a8df68924d910d7e498dc50cb49d431009322633a066543d1da83bb37c',
});

const ADVERSARIAL_LEGACY_VERIFIER = Object.freeze({
  codex: '4b4bd3d47a947dad0b6bb88c8c1ee5839992753591309fa285dd2d645c74c55c',
  agent: '923bb5c74d70436ee00b69e799cca24a94023420f3818b69561b81feadbd3867',
  cursorRootWithEmptyDirectory: '1d56ef053ae0ecc36759c3da399c0e5045a1e6767d050be8072de253ed72650d',
  cursorEmptyDirectory: '4b66bf93b3932a9539880b2421e35019af9daf84363a0246280ffcac173b2678',
});

const ADVERSARIAL_PACKAGE = Object.freeze({
  contentFingerprint: 'sha256:fa5267abd7d72ef804f848bc854eb94a73d60a50dc6dce97937f335601e6820c',
  modeFingerprint: 'sha256:ef5ef43837565656b9eb8bf031152a7d669329e0b13789128df1507db8f99f39',
  artifactFingerprint: 'sha256:b68f1089cb962f49001bdd90897c39ab54fd12f67198588baa67d217092bcb3c',
});

const ADVERSARIAL_RECEIPT_DIRECTORY = 'sha256:c998499fbdd7157a0996c1abad90ebac4f258174cc02f0f25237a74dfdaaa7db';

test('collector skips bytecode, keeps empty directories, and lists directories before their contents', () => {
  const dir = buildAdversarialTree();
  try {
    const entries = fingerprint.collectDirectoryEntries(dir, { skipBytecode: true });
    const listed = entries.map((entry) => `${entry.type}:${entry.path}`);
    assert.deepStrictEqual(listed, [
      'directory:a',
      'file:a/inner.txt',
      'file:a.txt',
      'file:b.txt',
      'directory:empty',
      'directory:sub',
      'file:sub/Z.txt',
      'file:sub/a.txt',
      'file:sub/binary.bin',
      'file:upper-B.txt',
    ]);
    const withBytecode = fingerprint.collectDirectoryEntries(dir, { skipBytecode: false }).map((entry) => entry.path);
    assert.ok(withBytecode.includes('skip.pyc'));
    assert.ok(withBytecode.includes('__pycache__/x.pyc'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collector honours locale ordering per directory', () => {
  const dir = buildAdversarialTree();
  try {
    const paths = fingerprint.collectDirectoryEntries(dir, { order: 'locale', skipBytecode: true })
      .filter((entry) => !entry.path.includes('/')).map((entry) => entry.path);
    assert.deepStrictEqual(paths, ['a', 'a.txt', 'b.txt', 'empty', 'sub', 'upper-B.txt']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collector refuses symlinks and non-physical roots', () => {
  const dir = tempDir('symlink');
  try {
    fs.writeFileSync(path.join(dir, 'real.txt'), 'x');
    fs.symlinkSync('real.txt', path.join(dir, 'link.txt'));
    assert.throws(() => fingerprint.collectDirectoryEntries(dir), /cannot fingerprint symlink 'link.txt'/);
    assert.throws(() => fingerprint.collectDirectoryEntries(path.join(dir, 'real.txt')), /not a physical directory/);
    fs.symlinkSync(dir, `${dir}-alias`);
    try {
      assert.throws(() => fingerprint.collectDirectoryEntries(`${dir}-alias`), /not a physical directory/);
    } finally {
      fs.rmSync(`${dir}-alias`, { force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('adversarial tree: writer values differ from the recorded legacy disk-walker values', () => {
  const dir = buildAdversarialTree();
  try {
    const flat = filesOnly(fingerprint.collectDirectoryEntries(dir, { skipBytecode: true }));
    // The old disk walkers visited a/inner.txt before a.txt (directory 'a' sorts
    // before 'a.txt' per directory); the flat writer sort visits a.txt first.
    // The two recorded values disagree on purpose.
    assert.notStrictEqual(ADVERSARIAL_WRITER.codeUnit, ADVERSARIAL_LEGACY_VERIFIER.codex);
    assert.notStrictEqual(ADVERSARIAL_WRITER.locale, ADVERSARIAL_LEGACY_VERIFIER.agent);
    assert.ok(flat.some((entry) => entry.path === 'a.txt') && flat.some((entry) => entry.path === 'a/inner.txt'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tree fingerprint reproduces the pinned writer values on the adversarial tree (empty directory and bytecode never count)', () => {
  const dir = buildAdversarialTree();
  try {
    const files = filesOnly(fingerprint.collectDirectoryEntries(dir, { skipBytecode: true }));
    assert.strictEqual(fingerprint.treeFingerprint(files), ADVERSARIAL_WRITER.merkleFilesOnlyRoot);
    const all = fingerprint.collectDirectoryEntries(dir, { skipBytecode: true });
    assert.strictEqual(fingerprint.treeFingerprint(all), ADVERSARIAL_WRITER.merkleFilesOnlyRoot);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collector asks lstat only about the root and regular files, never directories or links', () => {
  const dir = buildAdversarialTree();
  fs.symlinkSync('a.txt', path.join(dir, 'link-to-a'));
  const original = fs.lstatSync;
  const probed = [];
  fs.lstatSync = (target, ...rest) => { probed.push(path.relative(dir, String(target))); return original(target, ...rest); };
  try {
    fingerprint.collectDirectoryEntries(dir, { skipBytecode: true, symlinks: 'record' });
  } finally {
    fs.lstatSync = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(probed.includes(''), 'root is still lstat-checked');
  assert.ok(probed.includes('a.txt'));
  for (const skipped of ['a', 'sub', 'empty', 'link-to-a']) {
    assert.ok(!probed.includes(skipped), `${skipped} must be classified by its Dirent, not lstat`);
  }
});

test('package content and mode fingerprints reproduce the recorded recipe and separate content from mode', () => {
  const dir = buildAdversarialTree();
  try {
    const files = filesOnly(fingerprint.collectDirectoryEntries(dir, { order: 'locale', skipBytecode: true }));
    assert.deepStrictEqual(fingerprint.packageContentAndModeFingerprints(files), ADVERSARIAL_PACKAGE);
    const changedMode = files.map((file) => (file.path === 'a.txt' ? { ...file, mode: 0o755 } : file));
    const result = fingerprint.packageContentAndModeFingerprints(changedMode);
    assert.strictEqual(result.contentFingerprint, ADVERSARIAL_PACKAGE.contentFingerprint);
    assert.notStrictEqual(result.modeFingerprint, ADVERSARIAL_PACKAGE.modeFingerprint);
    assert.notStrictEqual(result.artifactFingerprint, ADVERSARIAL_PACKAGE.artifactFingerprint);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('directory entries fingerprint matches the receipt recipe (modes recorded, bytecode kept)', () => {
  const dir = buildAdversarialTree();
  try {
    const entries = fingerprint.collectDirectoryEntries(dir, { skipBytecode: false });
    assert.strictEqual(fingerprint.directoryEntriesFingerprint(entries), ADVERSARIAL_RECEIPT_DIRECTORY);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collector can skip symlinks, enforces the traversal budget, and rejects unknown options', () => {
  const dir = tempDir('options');
  try {
    fs.writeFileSync(path.join(dir, 'real.txt'), 'x');
    fs.writeFileSync(path.join(dir, 'other.txt'), 'y');
    fs.symlinkSync('real.txt', path.join(dir, 'link.txt'));
    const skipped = fingerprint.collectDirectoryEntries(dir, { symlinks: 'skip' }).map((entry) => entry.path);
    assert.deepStrictEqual(skipped, ['other.txt', 'real.txt']);
    fs.rmSync(path.join(dir, 'link.txt'));
    const { createTraversalBudget } = require('../scripts/lib/bounded-filesystem');
    assert.throws(
      () => fingerprint.collectDirectoryEntries(dir, { budget: createTraversalBudget({ maxFiles: 1 }) }),
      /maximum fingerprint file count/,
    );
    assert.throws(() => fingerprint.collectDirectoryEntries(dir, { order: 'natural' }), /unknown directory order/);
    assert.throws(() => fingerprint.collectDirectoryEntries(dir, { symlinks: 'follow' }), /unknown symlink policy/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the module depends only on Node built-ins and bounded-filesystem', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'content-fingerprint.js'), 'utf8');
  const required = [...source.matchAll(/require\('([^']+)'\)/g)].map((match) => match[1]).sort();
  assert.deepStrictEqual(required, ['./bounded-filesystem', 'node:crypto', 'node:fs', 'node:path']);
});

// 原始大小寫同名路徑只能在記憶體共存；保留舊向量以防排序與雜湊回歸。
test('original case-distinct in-memory tree retains its recorded fingerprints', () => {
  const dir = buildAdversarialTree();
  try {
    const entries = fingerprint.collectDirectoryEntries(dir).map((entry) => (
      entry.path === 'upper-B.txt' ? { ...entry, path: 'B.txt' } : entry
    ));
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    const codeUnitOrder = ['B.txt', '__pycache__', '__pycache__/x.pyc', 'a', 'a/inner.txt', 'a.txt', 'b.txt', 'empty', 'skip.pyc', 'sub', 'sub/Z.txt', 'sub/a.txt', 'sub/binary.bin'];
    const localeFiles = ['a/inner.txt', 'a.txt', 'b.txt', 'B.txt', 'sub/a.txt', 'sub/binary.bin', 'sub/Z.txt'];
    const complete = codeUnitOrder.map((name) => byPath.get(name));
    const source = localeFiles.map((name) => byPath.get(name));
    assert.strictEqual(fingerprint.treeFingerprint(source), '84ffd53938ed50bf6c1b6665f92cbf9feb93dba1e10da374a32531eba7cd2122');
    assert.strictEqual(fingerprint.treeFingerprint(complete), 'a81026d753add0b0096322e11412efde9b8257e6a3cbb5186462d8afacee3fa7');
    assert.strictEqual(fingerprint.directoryEntriesFingerprint(complete), 'sha256:580d562a776f02e67392cf5848dbb18a8294409cf0b7e0dea77519132fff113f');
    // 這兩個舊配方依路徑與內容建立紀錄，無須在磁碟建立大小寫同名檔案。
    const crypto = require('node:crypto');
    const record = (entry) => entry.type === 'directory' ? `D:${entry.path}\n`
      : `F:${entry.path}:${crypto.createHash('sha256').update(entry.content).digest('hex')}\n`;
    const localeOrder = ['__pycache__', '__pycache__/x.pyc', 'a', 'a/inner.txt', 'a.txt', 'b.txt', 'B.txt', 'empty', 'skip.pyc', 'sub', 'sub/a.txt', 'sub/binary.bin', 'sub/Z.txt'];
    const digestRecords = (names) => crypto.createHash('sha256').update(names.map((name) => record(byPath.get(name))).join('')).digest('hex');
    assert.strictEqual(digestRecords(localeOrder), '082c1b81f402a9162e67dc4d42165c8f7514b04e72ee5e041faa8f5b5178232c');
    assert.strictEqual(digestRecords(localeOrder.filter((name) => !name.startsWith('__pycache__') && name !== 'skip.pyc')), 'fe4ae3943f5ff730191cb595c5d83c68a78db0094dd4c7196de21a579f177db1');
    assert.deepStrictEqual(fingerprint.packageContentAndModeFingerprints(source), {
      contentFingerprint: 'sha256:923bb5c74d70436ee00b69e799cca24a94023420f3818b69561b81feadbd3867',
      modeFingerprint: 'sha256:b31c98683390e97e4079921cd89cc1ec2c7757aef576a21c7098891cdb94cc2f',
      artifactFingerprint: 'sha256:33834a3adf417353e49dbb518ff93816708afc9da2093b8b782a6efe6bf316ae',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- characterization ---

// Characterization of every tree-fingerprint site in the ledger of OpenSpec
// change unify-tree-fingerprint-algorithm (tasks 1.1 to 1.5). The tests pin
// today's values for the MIGRATE and STAYS sites so the migration cannot change
// a value silently. They hold on the unchanged tree and are rewritten per site
// as the migration lands.
//
// Oracles: checked-in package fingerprints.json, the adversarial fixture, pinned
// literal digests, and the frozen marker-less installer receipt and journal under
// tests/fixtures/tree-fingerprint/installer. No test here calls a removed
// directory-tree recipe or accepts a marker-less record.

const INSTALLER_FIXTURE = path.join(__dirname, 'fixtures', 'tree-fingerprint', 'installer');

// Portable disk-tree vectors were independently calculated from the documented recipes.
const GOLDEN = Object.freeze({
  receiptDirectory: 'sha256:c998499fbdd7157a0996c1abad90ebac4f258174cc02f0f25237a74dfdaaa7db',
  // tree-merkle-v1 over the complete view (bytecode kept, empty directory dropped),
  // independently calculated for the portable fixture.
  treeCompleteView: '2c0abd25ce032fe1989e0061318a6b1250e108300518a83201736feacf6434e7',
  // tree-merkle-v1 over the source view (bytecode skipped).
  treeSourceView: '7cd0eb904f97b8f1fb8739c89f8a769b1e5cc23c7eb53270d7aca42b451aa283',
  marketplace: '1c88b0645052c224f376c1e49e304899fda0f385b707faf8146f8c82f006645b',
  rollbackDirectory: 'directory:c022808b888f5a8d362a6bf8f8227480c8634ea95321edadf26c2642b7d49d22',
  rollbackFile: 'file:debd29241d0ff114ef5f5914063fa74abb97a77573e2e1c320eac1691f26445a',
  baselineSource: 'b24d5b99ad7e9cc2a57d4b1d7d04396f767d12a3d8a70b517f63e91643809a4c',
  receiptFileA: 'sha256:debd29241d0ff114ef5f5914063fa74abb97a77573e2e1c320eac1691f26445a',
  receiptCodeUnitSkipBytecode: 'sha256:23c1f361c0ac60cdf5dc9e4d0a3f70bae0468816f5ffeadfbe6538c486d4321d',
  receiptLocaleWithBytecode: 'sha256:e07226528f75e5661da255d756704d4319d30aef80f027302191f42d80b31d30',
  receiptLocaleSkipBytecode: 'sha256:6ea779294b4d281dbef036a25d962abd1101ba1187b516a29ea2b3fde428cbe4',
  treeRecordedLinks: '5acf349a6c5f919f8fd43b6683566f0b5cb6a35696d1292406024458d2a3d3c0',
  treeRecordedLinksSkipBytecode: '4cb316634d3859080521223c2be8a8d0ae8e132d4015b1b6b5ec8787631da9ed',
  treeSingleFileA: 'aba851c522e0ae7e70a8e631e3752e1c4560296be94f54ff06099f71f4339ac3',
});

function readJsonCharacterization(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function tempDirCharacterization(label) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `tree-fingerprint-${label}-`)));
}

function buildAdversarialTreeCharacterization() {
  const dir = tempDirCharacterization('adversarial');
  fs.cpSync(ADVERSARIAL, dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'empty'));
  fs.mkdirSync(path.join(dir, '__pycache__'));
  fs.writeFileSync(path.join(dir, '__pycache__', 'x.pyc'), 'pyc');
  fs.writeFileSync(path.join(dir, 'skip.pyc'), 'pyc2');
  for (const file of ['a.txt', 'a/inner.txt', 'upper-B.txt', 'b.txt', 'sub/Z.txt', 'sub/a.txt', 'sub/binary.bin']) {
    fs.chmodSync(path.join(dir, file), 0o644);
  }
  fs.chmodSync(path.join(dir, 'b.txt'), 0o755);
  return dir;
}

function withTree(callback) {
  const dir = buildAdversarialTreeCharacterization();
  try {
    return callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Row 1 (STAYS) harness-receipt fingerprintDirectory
// ---------------------------------------------------------------------------

test('row 1 STAYS: harness-receipt fingerprintDirectory keeps modes, empty directories, and bytecode', () => {
  withTree((dir) => {
    assert.strictEqual(receipts.fingerprintDirectory(dir), GOLDEN.receiptDirectory);
  });
});

test('tree-merkle-v1 pins the adversarial tree: complete view keeps bytecode, source view skips it, empty directories never count', () => {
  withTree((dir) => {
    const files = (options) => collectDirectoryEntries(dir, options).filter((entry) => entry.type === 'file');
    assert.strictEqual(treeFingerprint(files({})), GOLDEN.treeCompleteView);
    assert.strictEqual(treeFingerprint(files({ skipBytecode: true })), GOLDEN.treeSourceView);
    assert.notStrictEqual(GOLDEN.treeCompleteView, GOLDEN.treeSourceView);
  });
});

// ---------------------------------------------------------------------------
// Row 8 (MIGRATE recipe, KEEP walk) consumer gate fingerprintPath
// ---------------------------------------------------------------------------

test('row 8: gate fingerprintPath follows an approved-root symlink and returns empty for a missing path', () => {
  const root = tempDirCharacterization('gate-follow');
  try {
    fs.mkdirSync(path.join(root, 'real'));
    fs.writeFileSync(path.join(root, 'real', 'f.txt'), 'content');
    fs.mkdirSync(path.join(root, 'plain'));
    fs.writeFileSync(path.join(root, 'plain', 'f.txt'), 'content');
    fs.symlinkSync('real', path.join(root, 'linked'));
    assert.strictEqual(
      gateFingerprintPath(path.join(root, 'linked'), { allowedRoots: [root] }),
      gateFingerprintPath(path.join(root, 'plain')),
    );
    assert.strictEqual(gateFingerprintPath(path.join(root, 'absent')), '');
    assert.throws(() => gateFingerprintPath(path.join(root, 'linked')), /approved root/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Rows 9-10 (MIGRATE) agents-skills and publisher receipts
// ---------------------------------------------------------------------------

// Digest of the removed `path NUL bytes NUL` receipt recipe over the two files
// that row 9 writes, captured on 2026-11-02 before the recipe was deleted. Any
// value that is not the tree-merkle-v1 digest must read as drift.
const REMOVED_RECIPE_SOURCE_DIGEST = '7b8a0ea7b00375ee7a2c2809268b7fab3599c62534f642627e853fcd4406cd5f';

test('row 9: agents-skills receipt is tree-merkle-v1, a removed-recipe value under the marker is drift, and an unsupported generator version is rejected', () => {
  assert.strictEqual(agentsSkills.GENERATOR_VERSION, '1.1.0');
  const root = tempDirCharacterization('agents-skills');
  try {
    const skill = { id: 'sample', name: 'dhpk-sample', path: 'skills/dhpk-sample', lifecycle: 'promoted', surfaces: ['agent-plugin'] };
    const files = {
      'SKILL.md': '---\nname: dhpk-sample\ndescription: Fixture.\n---\n# Sample\n',
      'references/guide.md': '# Guide\n',
    };
    for (const [relative, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, skill.path, relative)), { recursive: true });
      fs.writeFileSync(path.join(root, skill.path, relative), content);
    }
    const inventory = {
      schema: 'dhpk.distribution-inventory.v2',
      skills: [skill],
      surface_membership: { 'agent-plugin': [skill.id] },
      retired_skills: [],
    };
    const outDir = path.join(root, '.agents', 'skills');
    agentsSkills.materializeAgentsSkillsProjection({ root, inventory, outDir });
    const receiptPath = path.join(outDir, '.dhpk-projection.json');
    const receipt = readJsonCharacterization(receiptPath);
    assert.strictEqual(receipt.generatorVersion, '1.1.0');
    assert.strictEqual(receipt.fingerprint_algorithm, 'tree-merkle-v1');
    assert.strictEqual(receipt.entries.length, 1);
    const entry = receipt.entries[0];
    const contents = entry.sourceFiles.map((file) => ({
      path: file.path,
      content: fs.readFileSync(path.join(root, skill.path, file.path)),
    }));
    assert.strictEqual(entry.sourceFingerprint, treeFingerprint(contents.map((file) => ({ ...file, type: 'file' }))));
    assert.deepStrictEqual(entry.sourceFiles.map((file) => file.path).sort(), Object.keys(files).sort());

    // A value from the removed recipe under the tree marker is drift, never accepted by trying both recipes.
    const drifted = { ...receipt, entries: receipt.entries.map((candidate) => ({ ...candidate, sourceFingerprint: REMOVED_RECIPE_SOURCE_DIGEST })) };
    fs.writeFileSync(receiptPath, `${JSON.stringify(drifted)}\n`);
    assert.ok(agentsSkills.validateAgentsSkillsProjection({ root, inventory, outDir }).errors.some((error) => /source fingerprint drifted/.test(error)));

    fs.writeFileSync(receiptPath, `${JSON.stringify({ ...receipt, generatorVersion: '0.9.0' })}\n`);
    assert.throws(
      () => agentsSkills.materializeAgentsSkillsProjection({ root, inventory, outDir }),
      /generator 1\.1\.0/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('row 10: publisher receipt is tree-merkle-v1 over real skills and an unsupported generator version is rejected', () => {
  assert.strictEqual(publisher.GENERATOR_VERSION, '2.1.0');
  const project = tempDirCharacterization('publisher');
  try {
    const result = spawnSync(process.execPath, [
      path.join(ROOT, 'scripts', 'ci', 'gen-agents-skills.js'),
      '--source-root', ROOT, '--project-root', project, '--profile', 'portable-core',
      '--claude-plugin-state', 'inactive',
    ], { cwd: ROOT, encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    const receiptPath = path.join(project, '.agents', '.dhpk-installed.json');
    const receipt = readJsonCharacterization(receiptPath);
    assert.strictEqual(receipt.generatorVersion, '2.1.0');
    assert.strictEqual(receipt.fingerprint_algorithm, 'tree-merkle-v1');
    let verified = 0;
    for (const entry of receipt.entries) {
      // Standalone dependencies are not under the skill directory: read those
      // from the generated copy, trusted only when it matches the recorded digest.
      const contents = entry.sourceFiles.map((file) => {
        const source = path.join(ROOT, entry.source, file.path);
        const generated = path.join(project, '.agents', 'skills', entry.name, file.path);
        const content = fs.existsSync(source) ? fs.readFileSync(source) : (fs.existsSync(generated) ? fs.readFileSync(generated) : null);
        return content && crypto.createHash('sha256').update(content).digest('hex') === file.digest ? { path: file.path, content } : null;
      });
      if (contents.some((file) => file === null)) continue;
      assert.strictEqual(entry.sourceFingerprint, treeFingerprint(contents.map((file) => ({ ...file, type: 'file' }))), entry.stableId);
      verified += 1;
    }
    assert.strictEqual(verified, receipt.entries.length, 'every entry is verifiable from its canonical source files');
    assert.ok(verified > 0, 'at least one entry must be verifiable from its canonical source files');

    const validate = () => spawnSync(process.execPath, [
      path.join(ROOT, 'scripts', 'ci', 'validate-agents-skills.js'), '--source-root', ROOT, '--project-root', project,
    ], { cwd: ROOT, encoding: 'utf8' });
    fs.writeFileSync(receiptPath, `${JSON.stringify({ ...receipt, generatorVersion: '0.9.0' })}\n`);
    const rejected = validate();
    assert.notStrictEqual(rejected.status, 0);
    assert.match(`${rejected.stdout}${rejected.stderr}`, /generator 2\.1\.0/);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Row 11 (MIGRATE directly) baseline source tree; rows 13-14 (STAYS)
// ---------------------------------------------------------------------------

const BASELINE_SCOPE = { fs, path, collectDirectoryEntries, treeFingerprint };

test('row 11: baseline sourceTreeFingerprint migrated directly to tree-merkle-v1 and now refuses symlinks', () => {
  const sourceTreeFingerprint = loadPrivateFunction('scripts/ci/project-agent-projection-baseline.js', 'sourceTreeFingerprint', BASELINE_SCOPE);
  const root = tempDirCharacterization('baseline');
  try {
    fs.cpSync(ADVERSARIAL, path.join(root, 'skill'), { recursive: true });
    const value = sourceTreeFingerprint(root, { path: 'skill' });
    const files = ['a/inner.txt', 'a.txt', 'b.txt', 'upper-B.txt', 'sub/a.txt', 'sub/binary.bin', 'sub/Z.txt'];
    assert.strictEqual(value, treeFingerprint(files.map((file) => ({ path: file, type: 'file', content: fs.readFileSync(path.join(ADVERSARIAL, file)) }))));
    fs.symlinkSync('a.txt', path.join(root, 'skill', 'link.txt'));
    assert.throws(() => sourceTreeFingerprint(root, { path: 'skill' }), /cannot fingerprint symlink 'link\.txt'/);
    assert.strictEqual(sourceTreeFingerprint(root, { path: '../escape' }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('row 11: baseline skips bytecode and ignores empty directories on the adversarial tree', () => {
  const sourceTreeFingerprint = loadPrivateFunction('scripts/ci/project-agent-projection-baseline.js', 'sourceTreeFingerprint', BASELINE_SCOPE);
  withTree((dir) => {
    const files = ['a/inner.txt', 'a.txt', 'b.txt', 'upper-B.txt', 'sub/a.txt', 'sub/binary.bin', 'sub/Z.txt'];
    const expected = treeFingerprint(files.map((file) => ({ path: file, type: 'file', content: fs.readFileSync(path.join(ADVERSARIAL, file)) })));
    assert.strictEqual(sourceTreeFingerprint(path.dirname(dir), { path: path.basename(dir) }), expected);
  });
});

test('row 12 STAYS: release packageFingerprints keeps content plus mode and the adversarial artifact value', () => {
  withTree((dir) => {
    const result = packageFingerprints(dir);
    assert.strictEqual(result.artifactFingerprint, 'sha256:b68f1089cb962f49001bdd90897c39ab54fd12f67198588baa67d217092bcb3c');
    assert.strictEqual(result.contentFingerprint, 'sha256:fa5267abd7d72ef804f848bc854eb94a73d60a50dc6dce97937f335601e6820c');
    assert.strictEqual(result.modeFingerprint, 'sha256:ef5ef43837565656b9eb8bf031152a7d669329e0b13789128df1507db8f99f39');
  });
});

test('row 13 STAYS: Claude marketplace package fingerprint filters transient entries', () => {
  withTree((dir) => {
    assert.strictEqual(marketplace.fingerprint(dir), GOLDEN.marketplace);
  });
});

test('row 14 STAYS: prepare-release digestPath records empty directories, absence, and refuses symlinks', () => {
  const lstatOrNull = (target) => { try { return fs.lstatSync(target); } catch (_error) { return null; } };
  const digestPath = loadPrivateFunction('scripts/release/prepare-release.js', 'digestPath', { crypto, fs, path, lstatOrNull });
  withTree((dir) => {
    assert.strictEqual(digestPath(dir), GOLDEN.rollbackDirectory);
    assert.strictEqual(digestPath(path.join(dir, 'a.txt')), GOLDEN.rollbackFile);
    assert.strictEqual(digestPath(path.join(dir, 'absent')), 'absent');
    fs.symlinkSync('a.txt', path.join(dir, 'link.txt'));
    assert.throws(() => digestPath(dir), /refuses symlink/);
  });
});

// ---------------------------------------------------------------------------
// Row 15 (MIGRATE) installer: frozen marker-less receipt and journal fixtures
// ---------------------------------------------------------------------------

test('row 15: the frozen marker-less receipt and journal are internally consistent', () => {
  const legacyReceipt = readJsonCharacterization(path.join(INSTALLER_FIXTURE, 'legacy-receipt.json'));
  const journal = readJsonCharacterization(path.join(INSTALLER_FIXTURE, 'legacy-journal.json'));
  assert.ok(!Object.hasOwn(legacyReceipt, 'fingerprint_algorithm'), 'a marker-less receipt carries no algorithm field');
  assert.ok(!Object.hasOwn(journal, 'fingerprint_algorithm'), 'a marker-less journal carries no algorithm field');
  const skills = legacyReceipt.managed_entries.skills['sample-skill'];
  const agent = legacyReceipt.managed_entries.agents['sample.toml'];

  const aggregate = crypto.createHash('sha256');
  for (const [relative, entry] of [['skills/sample-skill', skills], ['agents/sample.toml', agent]]) {
    aggregate.update(relative).update('\0').update(entry.source_fingerprint).update('\0');
  }
  assert.strictEqual(aggregate.digest('hex'), legacyReceipt.source_fingerprint);
  assert.strictEqual(journal.source_fingerprint, legacyReceipt.source_fingerprint);
  assert.deepStrictEqual(
    journal.mutations.map((mutation) => [mutation.destination, mutation.expected]).sort(),
    [['agents/sample.toml', agent.destination_fingerprint], ['skills/sample-skill', skills.destination_fingerprint]],
  );
});

// ---------------------------------------------------------------------------
// Rows 18-19 (MIGRATE call sites) codex-sync tree
// ---------------------------------------------------------------------------

test('rows 18-19 (JS side only): no codex-sync script computes a tree fingerprint', () => {
  const files = [
    'scripts/ci/validate-distribution.js',
    'scripts/ci/check-codex-discovery.js',
  ];
  const treeApis = /merkleFingerprint|collectDirectoryEntries|fingerprintDir|fingerprintPath|treeFingerprint|directoryEntriesFingerprint/;
  for (const file of files) {
    assert.ok(!treeApis.test(fs.readFileSync(path.join(ROOT, file), 'utf8')), `${file} must not compute a tree fingerprint`);
  }
});

test('rows 18-19: the sync tree holds only skill and AGENTS.md links', () => {
  let links = 0;
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        links += 1;
        assert.match(fs.readlinkSync(absolute), /^(\.\.\/\.\.\/skills\/[^/]+|\.\.\/AGENTS\.md)$/, absolute);
      } else if (entry.isDirectory()) {
        visit(absolute);
      }
    }
  };
  visit(path.join(ROOT, 'codex'));
  assert.ok(links > 0, 'the sync tree legitimately holds links');
});

// ---------------------------------------------------------------------------
// Golden digest & error-message locks for simplify T1 (#1368)
// ---------------------------------------------------------------------------

test('T1 golden: harness-receipt and directoryEntriesFingerprint pin order and bytecode variants', () => {
  withTree((dir) => {
    assert.strictEqual(receipts.fingerprintDirectory(dir), GOLDEN.receiptDirectory);
    assert.strictEqual(receipts.fingerprintForBytes(path.join(dir, 'a.txt')), GOLDEN.receiptFileA);
    assert.strictEqual(
      directoryEntriesFingerprint(collectDirectoryEntries(dir, { order: 'codeUnit', skipBytecode: true })),
      GOLDEN.receiptCodeUnitSkipBytecode,
    );
    assert.strictEqual(
      directoryEntriesFingerprint(collectDirectoryEntries(dir, { order: 'locale', skipBytecode: false })),
      GOLDEN.receiptLocaleWithBytecode,
    );
    assert.strictEqual(
      directoryEntriesFingerprint(collectDirectoryEntries(dir, { order: 'locale', skipBytecode: true })),
      GOLDEN.receiptLocaleSkipBytecode,
    );
  });
});

test('T1 golden: treeFingerprint records symlinks without dereferencing and fingerprintPath matches single leaf', () => {
  withTree((dir) => {
    assert.strictEqual(fingerprintPath(path.join(dir, 'a.txt')), GOLDEN.treeSingleFileA);
    fs.symlinkSync('sub', path.join(dir, 'linked-dir'));
    assert.strictEqual(
      treeFingerprint(collectDirectoryEntries(dir, { symlinks: 'record', skipBytecode: false })),
      GOLDEN.treeRecordedLinks,
    );
    assert.strictEqual(
      treeFingerprint(collectDirectoryEntries(dir, { symlinks: 'record', skipBytecode: true })),
      GOLDEN.treeRecordedLinksSkipBytecode,
    );
  });
});

test('T1 golden: fingerprintPath locks all 6 Cursor prefixes on physical tree walks', () => {
  // Deliberately unsorted so path sorting and leaf normalization stay pinned.
  const files = [
    { destination: 'rules/core/01-rule.mdc', content: Buffer.from('---\nalwaysApply: true\n---\nRule body\n', 'utf8'), mode: 0o644 },
    { destination: 'skills/z-skill/SKILL.md', content: Buffer.from('---\nname: z-skill\n---\n# Z\n', 'utf8'), mode: 0o644 },
    { destination: 'skills/a-skill/scripts/run.sh', content: Buffer.from('#!/bin/sh\necho ok\n', 'utf8'), mode: 0o755 },
    { destination: 'agents/reviewer.md', content: Buffer.from('# Reviewer\n', 'utf8'), mode: 0o644 },
    { destination: 'commands/check.md', content: Buffer.from('# Check\n', 'utf8'), mode: 0o644 },
    { destination: 'hooks/hooks.json', content: Buffer.from('{"hooks":{}}\n', 'utf8'), mode: 0o644 },
    { destination: 'agent-traps/_common/guard.md', content: Buffer.from('# Guard\n', 'utf8'), mode: 0o644 },
  ];
  const expected = {
    skills: '5261c0959f75b5d84a62dc88e3d9a78ffda2ce3889c2ea00ea662515327a060a',
    rules: '27c8f5985bc3659843a8a13a4fec0033d7e93bccaf67d4ac6539e3108dc58d0c',
    agents: '0b16bc04cd8b4ee6c5e8ca298c7f4b3f28a5e56a4ad0da38c2659fe644b53097',
    commands: '4dc732b0ed05bb66e36feaaab3b4d1561126e5eb34411bcf37c3b943088af26a',
    'hooks/hooks.json': 'b41c753366ba619555c029ce70c589630cc17537846f593c420f815d9bc82ba2',
    'agent-traps': '10f089e2edd25f3d89b1fc559437824727afc3873073e02bae436e029bccbe76',
    nonexistent: '',
  };
  const disk = tempDirCharacterization('cursor-virtual-parity');
  try {
    for (const file of files) {
      const target = path.join(disk, file.destination);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.content, { mode: file.mode });
    }
    for (const [prefix, digest] of Object.entries(expected)) {
      assert.strictEqual(fingerprintPath(path.join(disk, prefix)), digest, `disk parity ${prefix}`);
    }
  } finally {
    fs.rmSync(disk, { recursive: true, force: true });
  }
});

test('T1 golden: collectDirectoryEntries and fingerprintPath lock exact validation and symlink error messages', () => {
  const root = tempDirCharacterization('errors');
  try {
    const dir = path.join(root, 'dir');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'file.txt'), 'ok');
    const symlinkTarget = path.join(root, 'linked-root');
    fs.symlinkSync(dir, symlinkTarget);
    const symlinkChild = path.join(dir, 'linked-dir');
    fs.symlinkSync('dir', symlinkChild);

    assert.throws(() => collectDirectoryEntries(dir, { order: 'invalid' }), (err) => err.message === 'unknown directory order: invalid');
    assert.throws(() => collectDirectoryEntries(dir, { symlinks: 'invalid' }), (err) => err.message === 'unknown symlink policy: invalid');
    assert.throws(
      () => collectDirectoryEntries(symlinkTarget),
      (err) => err.message === `fingerprint root '${symlinkTarget}' is not a physical directory`,
    );
    assert.throws(
      () => collectDirectoryEntries(dir, { symlinks: 'refuse' }),
      (err) => err.message === "cannot fingerprint symlink 'linked-dir'",
    );
    assert.throws(
      () => fingerprintPath(symlinkChild),
      (err) => err.message === `cannot fingerprint symlink entry: ${symlinkChild}`,
    );

    if (process.platform !== 'win32') {
      fs.rmSync(symlinkChild);
      const fifo = path.join(dir, 'fifo-entry');
      const mkfifo = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
      if (mkfifo.status === 0) {
        assert.throws(
          () => collectDirectoryEntries(dir, { symlinks: 'refuse' }),
          (err) => err.message === "cannot fingerprint special entry 'fifo-entry'",
        );
        assert.throws(
          () => fingerprintPath(fifo),
          (err) => err.message === `cannot fingerprint special entry: ${fifo}`,
        );
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('content-fingerprint');
