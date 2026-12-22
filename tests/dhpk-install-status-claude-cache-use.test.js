'use strict';

// Issue #2412: the Claude plugin cache is user-wide, so a version that any
// project installs is in use, not stale.

const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { makeProject, setupClaudeEnv, writeFile, writeJson } = require('./_lib/claude-status-fixtures');
const { inspectStatus } = require('../scripts/lib/dhpk-install-status');

const ROOT = path.join(__dirname, '..');
const SOURCE = '1.0.0';
const OTHER = '0.9.0';

function setup(label) {
  const env = setupClaudeEnv(label);
  return { ...env, project: makeProject(env.root, 'project-a'), other: makeProject(env.root, 'project-b') };
}

function writeCache(env, pkg, version) {
  const dir = path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', pkg, version);
  writeJson(path.join(dir, '.claude-plugin', 'plugin.json'), { name: pkg, version });
  return dir;
}

function writeRegistry(env, plugins) {
  writeJson(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), { version: 2, plugins });
}

function projectRecord(projectPath, version) {
  return { scope: 'project', projectPath, version };
}

function status(env) {
  return inspectStatus({
    request: { surface: 'claude', projectRoot: env.project, strict: true, offline: true },
    root: ROOT,
    inventory: null,
    profiles: null,
    sourceVersion: SOURCE,
    env: { HOME: env.home, PATH: env.binDir },
  });
}

function cacheDrift(report) {
  return report.surfaces.claude.diagnostics.filter((item) => item.code === 'CACHE_DRIFT');
}

test('a version that another project installs is not stale', () => {
  const env = setup('cache-other-project');
  writeCache(env, 'dhpk-stacks', OTHER);
  // A registry value can be a list or one record, and bad records are skipped.
  for (const value of [[null, 'bad', projectRecord(env.other, OTHER)], projectRecord(env.other, OTHER)]) {
    writeRegistry(env, { 'dhpk-stacks@dhpk': value });
    const report = status(env);
    assert.strictEqual(report.surfaces.claude.caches[0].stale, false);
    assert.deepStrictEqual(cacheDrift(report), []);
    assert.strictEqual(report.exitCode, 0, JSON.stringify(report.diagnostics));
  }
});

test('a version that no record installs still raises CACHE_DRIFT', () => {
  const env = setup('cache-unused');
  writeCache(env, 'dhpk-stacks', OTHER);
  const report = status(env);
  assert.strictEqual(report.surfaces.claude.caches[0].stale, true);
  assert.strictEqual(cacheDrift(report).length, 1);
  assert.strictEqual(report.exitCode, 1);
});

test('a record of the other package does not mark the same version as used', () => {
  const env = setup('cache-other-package');
  writeCache(env, 'dhpk-stacks', OTHER);
  writeRegistry(env, { 'dhpk@dhpk': [projectRecord(env.other, OTHER)] });
  const report = status(env);
  assert.strictEqual(report.surfaces.claude.caches[0].stale, true);
  assert.strictEqual(cacheDrift(report).length, 1);
});

test('version pins ignore the version that another project installs', () => {
  const env = setup('cache-pins');
  writeFile(path.join(env.project, '.claude', 'dhpk-versions.json'), JSON.stringify({ verified: [{ range: '1.0.x' }] }));
  writeRegistry(env, { 'dhpk@dhpk': [projectRecord(env.other, OTHER)] });
  const report = status(env);
  const codes = report.surfaces.claude.diagnostics.map((item) => item.code);
  assert.ok(!codes.includes('VERSION_PIN_MISMATCH'), codes.join(', '));
  assert.deepStrictEqual(report.surfaces.claude.versionPins.flagged, []);
});

run('dhpk-install-status-claude-cache-use');
