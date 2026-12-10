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
const { exportPortableCore } = require('./_lib/portable-core-export');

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

run('verify-staged-package-version');
