'use strict';

// Coverage for scripts/ci/verify-staged-package-version.js — PACKAGE-gate
// version parity for the tracked Portable Core artifact at dist/plugin/
// (task 3.2). Uses an isolated --repo-root fixture rather than the real repo
// tree so the test does not depend on (and does not spuriously fail against)
// the current release version.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { exportPortableCore } = require('../scripts/lib/portable-core-export');

const { defaultSteps } = require('../scripts/release/package-gate');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'ci', 'verify-staged-package-version.js');

function fixtureRepo({ provenanceVersion = '9.9.9' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-verify-staged-version-'));
  const pkgDir = path.join(root, 'dist', 'plugin');
  fs.mkdirSync(path.join(pkgDir, '.codex-plugin'), { recursive: true });
  const manifestPath = path.join(pkgDir, '.codex-plugin', 'plugin.json');
  const manifest = Buffer.from(JSON.stringify({ name: 'dhpk', skills: './skills/' }));
  fs.writeFileSync(manifestPath, manifest);
  fs.writeFileSync(path.join(pkgDir, 'provenance.json'), JSON.stringify({
    schema: 'dhpk.portable-core-package.v1',
    sourceVersion: provenanceVersion,
    files: [{
      path: '.codex-plugin/plugin.json',
      sha256: crypto.createHash('sha256').update(manifest).digest('hex'),
    }],
  }));
  return root;
}

test('passes when the tracked Portable Core provenance matches the target version', () => {
  const root = fixtureRepo();
  try {
    const res = spawnSync('node', [CLI, '--version', '9.9.9', '--repo-root', root], { encoding: 'utf8' });
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /9\.9\.9/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects a non-semver target version', () => {
  const res = spawnSync('node', [CLI, '--version', 'not-semver'], { encoding: 'utf8' });
  assert.notStrictEqual(res.status, 0);
  assert.match(res.stderr, /semver/i);
});

test('fails when the tracked provenance sourceVersion drifts from the target', () => {
  const root = fixtureRepo({ provenanceVersion: '9.9.8' });
  try {
    const res = spawnSync('node', [CLI, '--version', '9.9.9', '--repo-root', root], { encoding: 'utf8' });
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /provenance sourceVersion.*9\.9\.8/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('against the real tracked repo, the tracked Portable Core version matches the current release', () => {
  const claudePlugin = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  // The CLI reads <root>/dist/plugin; hand it a bytecode-free export so hook
  // bytecode in a live checkout does not fail the check (ADR 0047).
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-verify-staged-real-'));
  try {
    fs.mkdirSync(path.join(root, 'dist'));
    fs.cpSync(exportPortableCore(), path.join(root, 'dist', 'plugin'), { recursive: true });
    const res = spawnSync('node', [CLI, '--version', claudePlugin.version, '--repo-root', root], { encoding: 'utf8' });
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The package gate's staged-package-version step, built for an explicit env
// (CI runs set CI=1, so the tests never rely on the ambient value). The fixture
// has no scripts/ tree, so the CLI path is pointed at the real script and the
// fixture is passed as --repo-root.
function stagedStepResult(root, env) {
  const step = defaultSteps(root, '9.9.9', env).find((s) => s.name === 'staged-package-version');
  const args = [CLI, ...step.args.slice(1), '--repo-root', root];
  return { step, res: spawnSync('node', args, { encoding: 'utf8' }) };
}

function plantBytecode(root) {
  const cacheDir = path.join(root, 'dist', 'plugin', 'com.anthropic.claude-code', 'scripts', 'hooks', '_lib', '__pycache__');
  fs.mkdirSync(cacheDir, { recursive: true });
  const pyc = path.join(cacheDir, 'helper.cpython-312.pyc');
  fs.writeFileSync(pyc, 'bytecode');
  return { cacheDir, pyc };
}

test('testPackageGate_bytecodeInLiveDirWithoutCI_stagedStepPassesAndLeavesLiveDirUntouched', () => {
  const root = fixtureRepo();
  try {
    const { cacheDir, pyc } = plantBytecode(root);
    const { step, res } = stagedStepResult(root, {});
    assert.ok(step.args.includes('--bytecode-free-export'), 'local step validates an export');
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.ok(fs.existsSync(cacheDir), '__pycache__ directory still present');
    assert.ok(fs.existsSync(pyc), '.pyc still present');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('testPackageGate_bytecodeInLiveDirWithCI_stagedStepFailsOnRealDirectory', () => {
  const root = fixtureRepo();
  try {
    plantBytecode(root);
    const { step, res } = stagedStepResult(root, { CI: '1' });
    assert.ok(!step.args.includes('--bytecode-free-export'), 'CI step validates the real directory');
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /unlisted file/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('testPackageGate_nonBytecodeFileChanged_stagedStepFailsInBothModes', () => {
  const root = fixtureRepo();
  try {
    plantBytecode(root);
    fs.writeFileSync(path.join(root, 'dist', 'plugin', '.codex-plugin', 'plugin.json'), '{"name":"changed"}');
    for (const env of [{}, { CI: '1' }]) {
      const { res } = stagedStepResult(root, env);
      assert.notStrictEqual(res.status, 0, `env ${JSON.stringify(env)} must fail`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('testBytecodeFreeExport_rootWithoutPackage_reportsSameErrorAsWithoutFlag', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-verify-staged-empty-'));
  try {
    const plain = spawnSync('node', [CLI, '--version', '9.9.9', '--repo-root', root], { encoding: 'utf8' });
    const flagged = spawnSync('node', [CLI, '--version', '9.9.9', '--repo-root', root, '--bytecode-free-export'], { encoding: 'utf8' });
    assert.notStrictEqual(flagged.status, 0);
    assert.strictEqual(flagged.status, plain.status);
    assert.strictEqual(flagged.stderr, plain.stderr);
    assert.match(flagged.stderr, /manifest not found/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('verify-staged-package-version');
