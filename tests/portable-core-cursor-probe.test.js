'use strict';

const { test, run: runSuite } = require('./_lib/tinytest');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'release', 'portable-core-cursor-probe.js');

function fakePackage(dir) {
  fs.mkdirSync(path.join(dir, '.cursor-plugin'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.cursor-plugin', 'plugin.json'), '{"name":"dhpk"}\n');
  fs.mkdirSync(path.join(dir, 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\n---\n');
}

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

test('testCursorProbe_scratchOut_stagesFixtureAndPrintsSteps', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-probe-'));
  const pkg = path.join(tmp, 'pkg');
  const out = path.join(tmp, 'out');
  fakePackage(pkg);
  const result = run(['--out', out, '--package', pkg]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(out, 'dhpk-portable-probe', '.cursor-plugin', 'plugin.json')));
  assert.ok(fs.existsSync(path.join(out, 'project', '.claude', 'agents', 'code-reviewer.md')));
  assert.match(result.stdout, /Developer: Reload Window/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('testCursorProbe_outInsideCheckout_refuses', () => {
  const result = run(['--out', path.join(__dirname, '..', 'tmp-cursor-probe')]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /outside the checkout/);
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'tmp-cursor-probe')), false);
});

test('testCursorProbe_nonEmptyOut_refuses', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-probe-'));
  const pkg = path.join(tmp, 'pkg');
  fakePackage(pkg);
  const result = run(['--out', tmp, '--package', pkg]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must be empty/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

runSuite('portable-core-cursor-probe');
