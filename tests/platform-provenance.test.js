'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { builtPackage } = require('./_lib/on-demand-packages-fixture');
const {
  RECEIPT_SCHEMA,
  SURFACE_OWNERS,
  assertCleanSourceCheckout,
  resolveGeneratedFromTree,
  validateSurfaceReceipt,
  readPackageProvenance,
  readProvenanceForValidation,
} = require('../scripts/lib/platform-provenance');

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
    targetTree: resolveGeneratedFromTree(root, targetCommit),
  };
}

function receiptFor(root, generatedFromCommit) {
  return surfaceReceipt({
    surface: 'agent-plugin',
    sourceVersion: '1.2.3',
    sourceCommit: generatedFromCommit,
    generatedFromCommit,
    generatedFromTree: resolveGeneratedFromTree(root, generatedFromCommit),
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
  assert.strictEqual(receipt.owner, SURFACE_OWNERS['agent-plugin']);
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

test('surface receipts can carry a normalized installation identity without changing their native schema', () => {
  const installation = {
    schema: 'dhpk.installation-receipt.v1',
    planId: 'd'.repeat(64),
    scope: 'project',
    profileId: 'minimal',
    selectedStableIds: ['flow-guide'],
    supportClosure: { stableIds: ['flow-guide'] },
    ownership: { owner: 'plugins/dhpk-agent', roots: ['plugins/dhpk-agent'] },
    fingerprints: { plan: 'd'.repeat(64), inventory: 'b'.repeat(64) },
    rollbackIdentity: 'e'.repeat(64),
  };
  const receipt = surfaceReceipt({
    surface: 'agent-plugin', sourceVersion: '1.2.3', sourceCommit: 'a'.repeat(40),
    inventoryDigest: 'b'.repeat(64), fingerprints: { 'dhpk-example': 'c'.repeat(64) }, installation,
  });
  assert.strictEqual(receipt.schema, RECEIPT_SCHEMA);
  assert.deepStrictEqual(receipt.installation, installation);
  assert.strictEqual(validateSurfaceReceipt(receipt, 'agent-plugin').ok, true);

  receipt.installation.rollbackIdentity = 'unsafe';
  assert.ok(validateSurfaceReceipt(receipt, 'agent-plugin').errors.some((error) => /rollbackIdentity/));
});

test('installation receipt identity rejects cross-owner cleanup roots and mismatched fingerprints', () => {
  const receipt = surfaceReceipt({
    surface: 'agent-plugin', sourceVersion: '1.2.3', sourceCommit: 'a'.repeat(40),
    inventoryDigest: 'b'.repeat(64), fingerprints: { package: 'c'.repeat(64) },
    installation: {
      schema: 'dhpk.installation-receipt.v1', planId: 'd'.repeat(64), scope: 'project', profileId: 'minimal',
      selectedStableIds: ['flow-guide'], supportClosure: { stableIds: ['flow-guide'] },
      ownership: { owner: 'foreign', roots: ['/', '../foreign', '.', 'C:\\Windows', '\\\\server\\share'] },
      fingerprints: { plan: 'e'.repeat(64), inventory: 'f'.repeat(64) }, rollbackIdentity: 'e'.repeat(64),
    },
  });
  const errors = validateSurfaceReceipt(receipt, 'agent-plugin').errors.join('\n');
  assert.match(errors, /owner must match receipt owner/);
  assert.match(errors, /ownership root is unsafe/);
  assert.match(errors, /fingerprints\.plan must match planId/);
  assert.match(errors, /fingerprints\.inventory must match inventoryDigest/);
});

test('tracked package receipts emit the shared installation identity', () => {
  const root = path.join(__dirname, '..');
  for (const relative of [
    path.join(builtPackage('cursor-plugin'), 'provenance.json'),
  ]) {
    const receipt = JSON.parse(fs.readFileSync(path.resolve(root, relative), 'utf8'));
    assert.strictEqual(receipt.installation.schema, 'dhpk.installation-receipt.v1', relative);
    assert.ok(receipt.installation.selectedStableIds.length > 0, relative);
    assert.strictEqual(receipt.installation.fingerprints.plan, receipt.installation.planId, relative);
    assert.strictEqual(receipt.installation.fingerprints.inventory, receipt.inventoryDigest, relative);
    assert.strictEqual(receipt.installation.ownership.owner, receipt.owner, relative);
  }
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
  const swapped = { ...receipt, owner: SURFACE_OWNERS['agent-plugin'] };
  const result = validateSurfaceReceipt(swapped, 'cursor-plugin');
  assert.strictEqual(result.ok, false);
  assert.ok(result.errors.some((error) => /owner/i.test(error)));
});

  // Merged from tests/platform-boundary.test.js.
  {

    const fs = require('node:fs');
    const path = require('node:path');
    const { validateAgentPluginPackage } = require('../scripts/lib/agent-plugin-package');
    const { validateCursorPackage } = require('../scripts/lib/cursor-package-validator');

    const ROOT = path.join(__dirname, '..');
    const INVENTORY = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests/distribution-inventory.json'), 'utf8'));

    test('Cursor native package is not accepted as a portable Agent Plugin package', () => {
      const result = validateAgentPluginPackage(builtPackage('cursor-plugin'));
      assert.strictEqual(result.ok, false);
      assert.ok(result.errors.some((error) => /plugin\.json|skills/i.test(error)));
      const cursor = validateCursorPackage({ packageRoot: builtPackage('cursor-plugin'), inventory: INVENTORY });
      assert.strictEqual(cursor.ok, true, cursor.errors.join('\n'));
    });
  }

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

run('platform-provenance');
