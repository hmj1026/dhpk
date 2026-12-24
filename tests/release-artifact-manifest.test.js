'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const {
  SCHEMA,
  PACKAGE_ROOTS,
  buildReleaseArtifactManifest,
  validateReleaseArtifactManifest,
  packageFingerprints,
} = require('../scripts/lib/release-artifact-manifest');

const ROOT = path.join(__dirname, '..');
const COMMITTED_ROOTS = ['dist/plugin', 'dist/stacks'];
const RECEIPT_SCHEMAS = ['dhpk.portable-core-package.v1', 'dhpk.portable-core-stacks.v1'];
const FIXTURE_IDENTITY = { targetCommit: 'a'.repeat(40), targetTree: 'b'.repeat(40) };

function currentIdentity() {
  const head = (revision) => execFileSync('git', ['rev-parse', revision], { cwd: ROOT, encoding: 'utf8' }).trim();
  return { targetCommit: head('HEAD'), targetTree: head('HEAD^{tree}') };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

function resealManifest(manifest) {
  const body = { ...manifest };
  delete body.manifestFingerprint;
  manifest.manifestFingerprint = `sha256:${crypto.createHash('sha256').update(JSON.stringify(canonical(body))).digest('hex')}`;
}

function build(root, identity) {
  return buildReleaseArtifactManifest({ root, ...identity, runId: 'test-run', version: '0.57.1' });
}

function validate(manifest, root, identity) {
  return validateReleaseArtifactManifest(manifest, { root, ...identity, expectedRunId: 'test-run', expectedVersion: '0.57.1' });
}

function withPackageFixture(fn) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-release-manifest-')));
  try {
    COMMITTED_ROOTS.forEach((packageRoot, index) => {
      fs.mkdirSync(path.join(root, packageRoot), { recursive: true });
      fs.writeFileSync(path.join(root, packageRoot, 'provenance.json'), `${JSON.stringify({ schema: RECEIPT_SCHEMAS[index], files: [] })}\n`);
      fs.writeFileSync(path.join(root, packageRoot, 'payload.txt'), 'payload\n', { mode: 0o644 });
    });
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('release artifact manifest binds the committed packages and validates cleanly', () => {
  const identity = currentIdentity();
  const manifest = build(ROOT, identity);
  assert.strictEqual(SCHEMA, 'dhpk.release-artifact-manifest.v2');
  assert.strictEqual(manifest.schema, SCHEMA);
  assert.deepStrictEqual(PACKAGE_ROOTS, COMMITTED_ROOTS);
  assert.deepStrictEqual(manifest.packageRoots, COMMITTED_ROOTS);
  assert.deepStrictEqual(manifest.packages.map((entry) => entry.packageRoot), COMMITTED_ROOTS);
  assert.deepStrictEqual(manifest.packages.map((entry) => entry.receiptSchema), RECEIPT_SCHEMAS);
  for (const entry of manifest.packages) {
    const receipt = fs.readFileSync(path.join(ROOT, entry.packageRoot, 'provenance.json'));
    assert.strictEqual(entry.receiptSha256, `sha256:${crypto.createHash('sha256').update(receipt).digest('hex')}`);
    assert.deepStrictEqual(entry.fingerprints, packageFingerprints(path.join(ROOT, entry.packageRoot)));
    assert.match(entry.bindingFingerprint, /^sha256:[0-9a-f]{64}$/);
  }
  const checked = validate(manifest, ROOT, identity);
  assert.strictEqual(checked.ok, true, checked.errors.join('; '));
});

test('release artifact manifest identifies stale targets, untrusted producers, and altered mode fingerprints', () => {
  withPackageFixture((root) => {
    const manifest = build(root, FIXTURE_IDENTITY);
    const rejects = (mutate, message) => {
      const altered = structuredClone(manifest);
      mutate(altered);
      resealManifest(altered);
      const result = validate(altered, root, FIXTURE_IDENTITY);
      assert.strictEqual(result.ok, false, message);
      assert.ok(result.errors.includes(message), `${message}: ${result.errors.join('; ')}`);
    };
    rejects((value) => { value.target.commit = '0'.repeat(40); }, 'manifest target commit/tree is stale or foreign to this checkout');
    rejects((value) => { value.producer.id = 'untrusted-cache'; }, 'manifest producer is not the trusted release package gate');
    rejects((value) => { value.runId = 'other-run'; }, 'manifest belongs to a different workflow run');
    rejects((value) => { value.version = '9.9.9'; }, 'manifest version does not match the release version');
    rejects((value) => { value.packages[0].fingerprints.modeFingerprint = `sha256:${'1'.repeat(64)}`; },
      'dist/plugin manifest identity does not match the current package');
  });
});

test('release artifact manifest refuses the old schema and any on-demand package', () => {
  withPackageFixture((root) => {
    const manifest = build(root, FIXTURE_IDENTITY);
    const refused = (label, mutate) => {
      const altered = structuredClone(manifest);
      mutate(altered);
      resealManifest(altered);
      assert.strictEqual(validate(altered, root, FIXTURE_IDENTITY).ok, false, label);
    };
    refused('old schema', (value) => { value.schema = 'dhpk.release-artifact-manifest.v1'; });
    refused('old surface list', (value) => { value.packageSurfaces = ['agent-plugin']; });
    refused('a surface entry', (value) => { value.packages[0].surface = 'agent-plugin'; });
    refused('an on-demand entry', (value) => { value.packages[0].packageRoot = 'dist/on-demand/dhpk-agent'; });
    refused('an on-demand root', (value) => { value.packageRoots.push('dist/on-demand/dhpk-agy'); });
    refused('an added on-demand package', (value) => {
      value.packages.push({ ...value.packages[0], packageRoot: 'dist/on-demand/dhpk-cursor' });
    });
    refused('a missing package', (value) => { value.packages.pop(); });
    refused('a duplicate package', (value) => { value.packages[1] = value.packages[0]; });
  });
});

test('release artifact manifest refuses drifted, missing, or foreign package trees', () => {
  for (const [label, mutate] of [
    ['changed bytes', (root) => fs.writeFileSync(path.join(root, 'dist/stacks/payload.txt'), 'changed\n')],
    ['changed mode', (root) => fs.chmodSync(path.join(root, 'dist/plugin/payload.txt'), 0o755)],
    ['added file', (root) => fs.writeFileSync(path.join(root, 'dist/plugin/extra.txt'), 'x\n')],
    ['missing package', (root) => fs.rmSync(path.join(root, 'dist/stacks'), { recursive: true })],
    ['foreign receipt', (root) => fs.writeFileSync(path.join(root, 'dist/plugin/provenance.json'), '{"schema":"other.v1"}\n')],
    ['symlinked entry', (root) => fs.symlinkSync('payload.txt', path.join(root, 'dist/plugin/link.txt'))],
  ]) {
    withPackageFixture((root) => {
      const manifest = build(root, FIXTURE_IDENTITY);
      mutate(root);
      assert.strictEqual(validate(manifest, root, FIXTURE_IDENTITY).ok, false, label);
    });
  }
  withPackageFixture((root) => {
    fs.writeFileSync(path.join(root, 'dist/plugin/provenance.json'), '{"schema":"other.v1"}\n');
    assert.throws(() => build(root, FIXTURE_IDENTITY), /dist\/plugin receipt schema/);
  });
});

test('package fingerprints distinguish byte changes from mode changes in a scratch package', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-release-package-fingerprint-'));
  const packageRoot = path.join(root, 'package');
  const packageFile = path.join(packageRoot, 'scripts', 'check.sh');
  try {
    fs.mkdirSync(path.dirname(packageFile), { recursive: true });
    fs.writeFileSync(packageFile, 'original bytes\n', { mode: 0o644 });
    const original = packageFingerprints(packageRoot);

    fs.writeFileSync(packageFile, 'changed bytes\n');
    const byteChange = packageFingerprints(packageRoot);
    assert.notStrictEqual(byteChange.contentFingerprint, original.contentFingerprint);
    assert.strictEqual(byteChange.modeFingerprint, original.modeFingerprint);

    fs.writeFileSync(packageFile, 'original bytes\n');
    fs.chmodSync(packageFile, 0o755);
    const modeChange = packageFingerprints(packageRoot);
    assert.strictEqual(modeChange.contentFingerprint, original.contentFingerprint);
    assert.notStrictEqual(modeChange.modeFingerprint, original.modeFingerprint);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('release-artifact-manifest');
