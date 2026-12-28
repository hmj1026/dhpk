'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  RECEIPT_SCHEMA,
  assertCleanSourceCheckout,
  validateSurfaceReceipt,
  readPackageProvenance,
  readProvenanceForValidation,
} = require('../scripts/lib/platform-provenance');

// --- platform provenance ---

// A surface receipt as the retired package generators wrote it.
const OWNERS = { 'agent-plugin': 'plugins/dhpk-agent', 'cursor-plugin': 'plugins/dhpk-cursor', 'agy-plugin': 'plugins/dhpk-agy' };
function surfaceReceipt({ surface, sourceCommit, generatedFromCommit = sourceCommit, fingerprints = {}, publicationMode = 'formal', releaseEligible = true, origin = null, ...rest }) {
  return {
    schema: RECEIPT_SCHEMA,
    surface,
    owner: OWNERS[surface],
    sourceCommit,
    generatedFromCommit,
    fingerprints,
    ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== null && value !== undefined)),
    ...(publicationMode !== 'formal' || releaseEligible !== true || origin ? { publicationMode, releaseEligible } : {}),
    ...(origin ? { origin } : {}),
    evidence: {},
  };
}

const treeOf = (root, commit) => git(root, ['rev-parse', commit + '^{tree}']);

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function gitFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-provenance-ancestry-')));
  fs.writeFileSync(path.join(root, 'README.md'), 'base\n');
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'provenance-test@example.invalid']);
  git(root, ['config', 'user.name', 'Provenance Test']);
  git(root, ['add', 'README.md']);
  git(root, ['commit', '-qm', 'base']);
  const baseCommit = git(root, ['rev-parse', 'HEAD']);

  git(root, ['checkout', '-q', '-b', 'generated']);
  fs.writeFileSync(path.join(root, 'generated.txt'), 'generated package input\n');
  git(root, ['add', 'generated.txt']);
  git(root, ['commit', '-qm', 'generate package']);
  const siblingCommit = git(root, ['rev-parse', 'HEAD']);

  git(root, ['checkout', '-q', '-b', 'target', baseCommit]);
  fs.writeFileSync(path.join(root, 'target.txt'), 'release target\n');
  git(root, ['add', 'target.txt']);
  git(root, ['commit', '-qm', 'release target']);
  const targetCommit = git(root, ['rev-parse', 'HEAD']);

  return {
    root,
    baseCommit,
    siblingCommit,
    targetCommit,
    targetTree: treeOf(root, targetCommit),
  };
}

function receiptFor(root, generatedFromCommit) {
  return surfaceReceipt({
    surface: 'agent-plugin',
    sourceVersion: '1.2.3',
    sourceCommit: generatedFromCommit,
    generatedFromCommit,
    generatedFromTree: treeOf(root, generatedFromCommit),
    inventoryDigest: 'b'.repeat(64),
    fingerprints: { 'dhpk-example': 'c'.repeat(64) },
  });
}

test('surface receipts carry an owner that is independent per publication surface', () => {
  const receipt = surfaceReceipt({
    surface: 'agent-plugin',
    sourceVersion: '1.2.3',
    sourceCommit: 'a'.repeat(40),
    inventoryDigest: 'b'.repeat(64),
    fingerprints: { 'dhpk-example': 'c'.repeat(64) },
    route: 'local-agent-plugin',
  });
  assert.strictEqual(receipt.schema, RECEIPT_SCHEMA);
  assert.strictEqual(receipt.surface, 'agent-plugin');
  assert.strictEqual(receipt.owner, OWNERS['agent-plugin']);
  assert.strictEqual(validateSurfaceReceipt(receipt, 'agent-plugin').ok, true);
  assert.strictEqual(validateSurfaceReceipt(receipt, 'cursor-plugin').ok, false);
});

test('preview receipts are rejected by formal validation unless explicitly allowed', () => {
  const receipt = surfaceReceipt({
    surface: 'agent-plugin',
    sourceVersion: '1.2.3',
    sourceCommit: 'a'.repeat(40),
    inventoryDigest: 'b'.repeat(64),
    fingerprints: { package: 'c'.repeat(64) },
    publicationMode: 'preview',
    releaseEligible: false,
    origin: {
      baseCommit: 'd'.repeat(40),
      baseTree: 'e'.repeat(40),
      snapshotCommit: 'a'.repeat(40),
      snapshotTree: 'f'.repeat(40),
      changeCounts: { modified: 1, deleted: 0, added: 0, modeChanged: 0, bytes: 4 },
    },
  });
  const formal = validateSurfaceReceipt(receipt, 'agent-plugin');
  assert.strictEqual(formal.ok, false);
  assert.match(formal.errors.join('\n'), /preview/i);
  const preview = validateSurfaceReceipt(receipt, 'agent-plugin', { allowPreview: true });
  assert.strictEqual(preview.ok, true, preview.errors.join('; '));
});

test('AGY preview receipts remain rejected after common-schema remapping', () => {
  const receipt = surfaceReceipt({
    surface: 'agy-plugin',
    sourceVersion: '1.2.3',
    sourceCommit: 'a'.repeat(40),
    inventoryDigest: 'b'.repeat(64),
    fingerprints: { package: 'c'.repeat(64) },
    publicationMode: 'preview',
    releaseEligible: false,
  });
  const agyReceipt = { ...receipt, schema: 'dhpk.agy-plugin.v1', provenanceSchema: RECEIPT_SCHEMA };
  const formal = validateSurfaceReceipt({ ...agyReceipt, schema: agyReceipt.provenanceSchema }, 'agy-plugin');
  assert.strictEqual(formal.ok, false);
  assert.match(formal.errors.join('\n'), /preview/i);
});

test('standalone surface receipts retain closure identity and validate as a distinct selection mode', () => {
  const receipt = surfaceReceipt({
    surface: 'agent-plugin',
    sourceVersion: '1.2.3',
    sourceCommit: 'a'.repeat(40),
    inventoryDigest: 'b'.repeat(64),
    fingerprints: { 'dhpk-example': 'c'.repeat(64) },
    profileId: 'standalone',
    selectionMode: 'standalone',
    requestedStableIds: ['code-trace'],
    selectedStableIds: ['code-trace'],
    emittedStableIds: ['code-trace'],
    compatibilityMode: 'standalone',
    selectionPolicyVersion: 'dhpk.capability-bundle-selection.v1',
    selectionFingerprint: 'd'.repeat(64),
    dependencyClosure: { skillIds: ['code-trace'], supportingAssetIds: [], runtimeSupportIds: [], files: [] },
  });
  assert.strictEqual(validateSurfaceReceipt(receipt, 'agent-plugin').ok, true);
  assert.deepStrictEqual(receipt.requestedStableIds, ['code-trace']);
});

test('surface receipts expose generated-input identity separately from the release target', () => {
  const receipt = surfaceReceipt({
    surface: 'agent-plugin',
    sourceVersion: '1.2.3',
    sourceCommit: 'a'.repeat(40),
    generatedFromCommit: 'a'.repeat(40),
    generatedFromTree: 'd'.repeat(40),
    inventoryDigest: 'b'.repeat(64),
    fingerprints: { 'dhpk-example': 'c'.repeat(64) },
  });
  assert.strictEqual(receipt.generatedFromCommit, 'a'.repeat(40));
  assert.strictEqual(receipt.generatedFromTree, 'd'.repeat(40));
  assert.strictEqual(validateSurfaceReceipt(receipt, 'agent-plugin').ok, true);
});

test('receipt validation rejects generated input from a sibling commit at the target checkout', () => {
  const fixture = gitFixture();
  try {
    const result = validateSurfaceReceipt(receiptFor(fixture.root, fixture.siblingCommit), 'agent-plugin', {
      root: fixture.root,
      targetCommit: fixture.targetCommit,
      targetTree: fixture.targetTree,
    });
    assert.strictEqual(result.ok, false, 'sibling generated input must not pass exact-head validation');
    assert.match(result.errors.join('\n'), /not an ancestor|ancestor/i);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('receipt validation accepts generated input from an ancestor commit at the target checkout', () => {
  const fixture = gitFixture();
  try {
    const result = validateSurfaceReceipt(receiptFor(fixture.root, fixture.baseCommit), 'agent-plugin', {
      root: fixture.root,
      targetCommit: fixture.targetCommit,
      targetTree: fixture.targetTree,
    });
    assert.strictEqual(result.ok, true, result.errors.join('; '));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('receipt validation rejects a target tree that does not match the target commit', () => {
  const fixture = gitFixture();
  try {
    const result = validateSurfaceReceipt(receiptFor(fixture.root, fixture.baseCommit), 'agent-plugin', {
      root: fixture.root,
      targetCommit: fixture.targetCommit,
      targetTree: '0'.repeat(40),
    });
    assert.strictEqual(result.ok, false, 'target tree must describe the target commit');
    assert.match(result.errors.join('\n'), /target tree does not match/i);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('provenance-bound generation rejects a dirty source checkout', () => {
  const fixture = gitFixture();
  try {
    assert.strictEqual(assertCleanSourceCheckout(fixture.root), true);
    fs.writeFileSync(path.join(fixture.root, 'dirty.txt'), 'uncommitted source input\n');
    assert.throws(
      () => assertCleanSourceCheckout(fixture.root),
      /source checkout must be clean/i,
    );
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('receipt validation rejects an owner or surface swap', () => {
  const receipt = surfaceReceipt({
    surface: 'cursor-plugin',
    sourceVersion: '1.2.3',
    sourceCommit: 'a'.repeat(40),
    inventoryDigest: 'b'.repeat(64),
    fingerprints: {},
  });
  const swapped = { ...receipt, owner: OWNERS['agent-plugin'] };
  const result = validateSurfaceReceipt(swapped, 'cursor-plugin');
  assert.strictEqual(result.ok, false);
  assert.ok(result.errors.some((error) => /owner/i.test(error)));
});

  // Merged from tests/platform-conformance.test.js.
  {

    // Thin platform format conformance only. Consumer command behavior is covered
    // by the executable consumer-probe suites.

    const fs = require('node:fs');
    const path = require('node:path');
    const { createHostProjectionConformance } = require('./_lib/host-projection-conformance');

    const ROOT = path.join(__dirname, '..');
    const read = (relative) => fs.readFileSync(path.resolve(ROOT, relative), 'utf8');
    const manifest = (relative) => JSON.parse(read(relative));
    const PLATFORM_CONFORMANCE = createHostProjectionConformance({
      root: ROOT,
      assert,
    });

    test('four platforms retain their projected manifest format contracts', () => {
      assert.deepStrictEqual(PLATFORM_CONFORMANCE.map((entry) => entry.platform), ['claude', 'codex', 'agy', 'cursor']);
      for (const entry of PLATFORM_CONFORMANCE) {
        const value = manifest(entry.manifest);
        entry.assertFormat(value);
      }
    });

    test('a Cursor skills field that names a missing directory is refused', () => {
      const cursor = PLATFORM_CONFORMANCE.find((entry) => entry.platform === 'cursor');
      const value = manifest(cursor.manifest);
      assert.throws(() => cursor.assertFormat({ ...value, skills: './missing-skills/' }), /missing|skills/i);
    });
  }

test('installation receipt refuses a foreign owner, unsafe roots, and mismatched fingerprints', () => {
  const installation = {
    schema: 'dhpk.installation-receipt.v1',
    planId: 'd'.repeat(64),
    scope: 'project',
    profileId: 'minimal',
    selectedStableIds: ['flow-guide'],
    supportClosure: { stableIds: ['flow-guide'] },
    ownership: { owner: OWNERS['agent-plugin'], roots: ['skills'] },
    fingerprints: { plan: 'd'.repeat(64), inventory: 'b'.repeat(64) },
    rollbackIdentity: 'e'.repeat(64),
  };
  const errorsFor = (overrides) => validateSurfaceReceipt(surfaceReceipt({
    surface: 'agent-plugin',
    sourceVersion: '1.2.3',
    sourceCommit: 'a'.repeat(40),
    inventoryDigest: 'b'.repeat(64),
    fingerprints: { package: 'c'.repeat(64) },
    installation: { ...installation, ...overrides },
  }), 'agent-plugin').errors;
  assert.deepStrictEqual(errorsFor({}), []);
  assert.deepStrictEqual(errorsFor({ ownership: { owner: 'foreign', roots: ['skills'] } }),
    ['provenance installation ownership owner must match receipt owner']);
  for (const root of ['/', '../x']) {
    assert.deepStrictEqual(errorsFor({ ownership: { owner: OWNERS['agent-plugin'], roots: [root] } }),
      [`provenance installation ownership root is unsafe: ${root}`]);
  }
  assert.deepStrictEqual(errorsFor({ fingerprints: { plan: 'e'.repeat(64), inventory: 'f'.repeat(64) } }), [
    'provenance installation fingerprints.plan must match planId',
    'provenance installation fingerprints.inventory must match inventoryDigest',
  ]);
});

test('readProvenanceForValidation reports absent, parsed, and unreadable provenance', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-provenance-read-')));
  try {
    assert.strictEqual(readProvenanceForValidation(root), null);
    fs.writeFileSync(path.join(root, 'provenance.json'), '{"surface":"agent-plugin"}');
    assert.deepStrictEqual(readProvenanceForValidation(root), { provenance: { surface: 'agent-plugin' } });
    fs.writeFileSync(path.join(root, 'provenance.json'), '{not json');
    const broken = readProvenanceForValidation(root);
    assert.deepStrictEqual(Object.keys(broken), ['error']);
    assert.match(broken.error, /JSON/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('testReadPackageProvenance_foreignOwnerOrSurface_isRefused', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-provenance-foreign-')));
  const valid = {
    ...surfaceReceipt({
      surface: 'agy-plugin',
      sourceVersion: '1.2.3',
      sourceCommit: 'a'.repeat(40),
      inventoryDigest: 'b'.repeat(64),
      packageRoot: 'plugins/dhpk-agy',
    }),
    schema: 'dhpk.agy-plugin.v1',
  };
  const errorsFor = (receipt) => {
    fs.writeFileSync(path.join(root, 'provenance.json'), JSON.stringify(receipt));
    return readPackageProvenance(root, { surface: 'agy-plugin' }).errors;
  };
  try {
    assert.deepStrictEqual(errorsFor(valid), []);
    assert.deepStrictEqual(errorsFor({ ...valid, owner: OWNERS['cursor-plugin'] }),
      ["provenance owner 'plugins/dhpk-cursor' does not own surface 'agy-plugin'"]);
    assert.deepStrictEqual(errorsFor({ ...valid, surface: 'cursor-plugin', owner: OWNERS['cursor-plugin'] }),
      ["provenance surface 'cursor-plugin' does not match expected 'agy-plugin'"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('testReadPackageProvenance_agentPluginWithoutFingerprintAlgorithm_isRefused', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-provenance-algorithm-')));
  const receipt = surfaceReceipt({
    surface: 'agent-plugin',
    sourceVersion: '1.2.3',
    sourceCommit: 'a'.repeat(40),
    inventoryDigest: 'b'.repeat(64),
    packageRoot: 'plugins/dhpk-agent',
  });
  const errorsFor = (value) => {
    fs.writeFileSync(path.join(root, 'provenance.json'), JSON.stringify(value));
    return readPackageProvenance(root, { surface: 'agent-plugin' }).errors;
  };
  try {
    assert.deepStrictEqual(errorsFor({ ...receipt, fingerprintAlgorithm: 'tree-merkle-v1' }), []);
    const refused = errorsFor(receipt);
    assert.strictEqual(refused.length, 1, refused.join('; '));
    assert.match(refused[0], /'fingerprintAlgorithm' must be "tree-merkle-v1" but the observed value is absent/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- sync develop ---

// Coverage for scripts/release/sync-develop.sh — post-release develop
// reconciliation. Idle trees (identical to main, including after a squash)
// must force-with-lease develop onto main. Any movement or tree difference
// fails closed without rewriting refs.

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'release', 'sync-develop.sh');

function gitSyncDevelop(cwd, args) {
  return execFileSync('git', [
    '-c', 'user.name=sync-develop-test',
    '-c', 'user.email=sync-develop@example.invalid',
    '-c', 'commit.gpgsign=false',
    ...args,
  ], { cwd, encoding: 'utf8' });
}

function setupPair() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-sync-develop-'));
  const remote = path.join(tmp, 'remote.git');
  const repo = path.join(tmp, 'repo');
  execFileSync('git', ['init', '--bare', remote], { encoding: 'utf8' });
  fs.mkdirSync(repo);
  gitSyncDevelop(repo, ['init', '-b', 'develop']);
  gitSyncDevelop(repo, ['remote', 'add', 'origin', remote]);
  fs.writeFileSync(path.join(repo, 'README'), 'seed\n');
  gitSyncDevelop(repo, ['add', 'README']);
  gitSyncDevelop(repo, ['commit', '-m', 'seed']);
  gitSyncDevelop(repo, ['push', '-u', 'origin', 'develop']);
  gitSyncDevelop(repo, ['checkout', '-b', 'main']);
  gitSyncDevelop(repo, ['push', '-u', 'origin', 'main']);
  gitSyncDevelop(repo, ['checkout', 'develop']);
  return { tmp, remote, repo };
}

function remoteSha(remote, branch) {
  return execFileSync('git', ['-C', remote, 'rev-parse', branch], { encoding: 'utf8' }).trim();
}

function runSync(repo, extraEnv = {}) {
  return spawnSync('bash', [SCRIPT], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'sync-develop-test',
      GIT_AUTHOR_EMAIL: 'sync-develop@example.invalid',
      GIT_COMMITTER_NAME: 'sync-develop-test',
      GIT_COMMITTER_EMAIL: 'sync-develop@example.invalid',
      GITHUB_REF_NAME: 'v1.2.3',
      ...extraEnv,
    },
  });
}

function squashDevelopOntoMain(repo) {
  gitSyncDevelop(repo, ['checkout', 'develop']);
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'released\n');
  gitSyncDevelop(repo, ['add', 'feature.txt']);
  gitSyncDevelop(repo, ['commit', '-m', 'feature on develop']);
  gitSyncDevelop(repo, ['push', 'origin', 'develop']);
  gitSyncDevelop(repo, ['checkout', 'main']);
  gitSyncDevelop(repo, ['merge', '--squash', 'develop']);
  gitSyncDevelop(repo, ['commit', '-m', 'Release v1.2.3']);
  gitSyncDevelop(repo, ['push', 'origin', 'main']);
  gitSyncDevelop(repo, ['checkout', 'develop']);
}

test('sync-develop.sh exists as the CI-owned writer', () => {
  assert.ok(fs.existsSync(SCRIPT), 'missing scripts/release/sync-develop.sh');
});

test('sync-develop requires a valid release PR head SHA before fetching or rewriting', () => {
  const { tmp, remote, repo } = setupPair();
  try {
    const developBefore = remoteSha(remote, 'develop');
    const res = runSync(repo, { DHPK_RELEASE_EXPECTED_DEVELOP_SHA: 'not-a-sha' });
    assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stderr, /expected release PR head SHA is invalid/i);
    assert.strictEqual(remoteSha(remote, 'develop'), developBefore);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('identical trees after squash align develop onto main with force-with-lease', () => {
  const { tmp, remote, repo } = setupPair();
  try {
    squashDevelopOntoMain(repo);
    const mainBefore = remoteSha(remote, 'main');
    const developBefore = remoteSha(remote, 'develop');
    assert.notStrictEqual(developBefore, mainBefore, 'fixture must diverge in history');
    const treeDiff = spawnSync('git', ['-C', repo, 'diff', '--quiet', 'origin/main', 'origin/develop']);
    assert.strictEqual(treeDiff.status, 0, 'fixture trees must match');

    const res = runSync(repo, { DHPK_RELEASE_EXPECTED_DEVELOP_SHA: developBefore });
    assert.strictEqual(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /idle-align PASS/);
    assert.strictEqual(remoteSha(remote, 'develop'), mainBefore);
    assert.notStrictEqual(remoteSha(remote, 'develop'), developBefore);
    assert.ok(!res.stdout.includes('git merge --no-ff') && !/back-merge PASS/.test(res.stdout));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('idle alignment refuses when develop advances beyond the release PR head', () => {
  const { tmp, remote, repo } = setupPair();
  try {
    squashDevelopOntoMain(repo);
    const releasePrHead = remoteSha(remote, 'develop');
    fs.writeFileSync(path.join(repo, 'unique.txt'), 'post-release work\n');
    gitSyncDevelop(repo, ['add', 'unique.txt']);
    gitSyncDevelop(repo, ['commit', '-m', 'post-release develop work']);
    gitSyncDevelop(repo, ['push', 'origin', 'develop']);
    const developBefore = remoteSha(remote, 'develop');
    const mainBefore = remoteSha(remote, 'main');

    const res = runSync(repo, { DHPK_RELEASE_EXPECTED_DEVELOP_SHA: releasePrHead });
    assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(`${res.stdout}\n${res.stderr}`, /advanced|moved|expected.*develop/i);
    assert.strictEqual(remoteSha(remote, 'develop'), developBefore);
    assert.strictEqual(remoteSha(remote, 'main'), mainBefore);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('develop tree differences fail closed without force-with-lease', () => {
  const { tmp, remote, repo } = setupPair();
  try {
    squashDevelopOntoMain(repo);
    fs.writeFileSync(path.join(repo, 'unique.txt'), 'only on develop\n');
    gitSyncDevelop(repo, ['add', 'unique.txt']);
    gitSyncDevelop(repo, ['commit', '-m', 'unique develop work']);
    gitSyncDevelop(repo, ['push', 'origin', 'develop']);
    const developBefore = remoteSha(remote, 'develop');
    const mainBefore = remoteSha(remote, 'main');

    const res = runSync(repo, { DHPK_RELEASE_EXPECTED_DEVELOP_SHA: developBefore });
    assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(`${res.stdout}\n${res.stderr}`, /preserving|tree differs/i);
    assert.strictEqual(remoteSha(remote, 'develop'), developBefore);
    assert.strictEqual(remoteSha(remote, 'main'), mainBefore);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('force-with-lease rejection fails closed with refs and recovery guidance', () => {
  const { tmp, remote, repo } = setupPair();
  try {
    squashDevelopOntoMain(repo);
    const developBefore = remoteSha(remote, 'develop');
    const mainBefore = remoteSha(remote, 'main');
    const hook = path.join(remote, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    const res = runSync(repo, { DHPK_RELEASE_EXPECTED_DEVELOP_SHA: developBefore });
    assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(`${res.stdout}\n${res.stderr}`, /force-with-lease|recovery/i);
    assert.match(`${res.stdout}\n${res.stderr}`, new RegExp(`main=${mainBefore}`));
    assert.match(`${res.stdout}\n${res.stderr}`, new RegExp(`develop=${developBefore}`));
    assert.strictEqual(remoteSha(remote, 'develop'), developBefore);
    assert.strictEqual(remoteSha(remote, 'main'), mainBefore);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('divergent trees fail closed and leave both remote branches unchanged', () => {
  const { tmp, remote, repo } = setupPair();
  try {
    fs.writeFileSync(path.join(repo, 'conflict.txt'), 'develop side\n');
    gitSyncDevelop(repo, ['add', 'conflict.txt']);
    gitSyncDevelop(repo, ['commit', '-m', 'develop conflict']);
    gitSyncDevelop(repo, ['push', 'origin', 'develop']);
    gitSyncDevelop(repo, ['checkout', 'main']);
    fs.writeFileSync(path.join(repo, 'conflict.txt'), 'main side\n');
    gitSyncDevelop(repo, ['add', 'conflict.txt']);
    gitSyncDevelop(repo, ['commit', '-m', 'main conflict']);
    gitSyncDevelop(repo, ['push', 'origin', 'main']);
    gitSyncDevelop(repo, ['checkout', 'develop']);
    const developBefore = remoteSha(remote, 'develop');
    const mainBefore = remoteSha(remote, 'main');

    const res = runSync(repo, { DHPK_RELEASE_EXPECTED_DEVELOP_SHA: developBefore });
    assert.notStrictEqual(res.status, 0);
    assert.match(`${res.stdout}\n${res.stderr}`, /recovery/i);
    assert.strictEqual(remoteSha(remote, 'develop'), developBefore);
    assert.strictEqual(remoteSha(remote, 'main'), mainBefore);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

run('release-provenance');
