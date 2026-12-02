'use strict';

// build.js: merged file map, atomic publish, deterministic output, and --check drift.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { buildPackageFiles, check, publish } = require('../scripts/build/build');
const { checkPackage } = require('../scripts/build/check-package');
const { fingerprint } = require('../scripts/ci/gen-claude-marketplace-package');

const ROOT = path.join(__dirname, '..');

function tempDir() {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-portable-core-test-'));
}

test('build map: merges skills, manifests, AGY form and passes the package check', () => {
  const files = buildPackageFiles({ root: ROOT });
  assert.deepStrictEqual([...files.keys()], [...files.keys()].sort());
  assert.ok(files.has('.codex-plugin/plugin.json'));
  assert.ok(files.has('.antigravity-plugin/plugin.json'));
  assert.ok([...files.keys()].some((relative) => relative.startsWith('skills/flow-guide/')));
  assert.ok([...files.keys()].some((relative) => relative.startsWith('agents/')));
  assert.ok(!files.has('plugin.json'));
  assert.strictEqual(checkPackage(files).ok, true);
});

test('build output holds no absolute path or timestamp in the receipt', () => {
  const receipt = buildPackageFiles({ root: ROOT }).get('provenance.json').content.toString('utf8');
  assert.ok(!receipt.includes(ROOT), 'receipt must not embed the checkout path');
  assert.ok(!/\d{4}-\d{2}-\d{2}T\d{2}:/.test(receipt), 'receipt must not embed a timestamp');
  assert.strictEqual(JSON.parse(receipt).schema, 'dhpk.portable-core-package.v1');
});

test('publish twice yields the same fingerprint and the written tree passes the package check', () => {
  const parent = tempDir();
  try {
    const out = path.join(parent, 'plugin');
    publish({ root: ROOT, out });
    const first = fingerprint(out);
    publish({ root: ROOT, out });
    assert.strictEqual(fingerprint(out), first);
    assert.strictEqual(checkPackage(out).ok, true);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('check: passes on a fresh build and lists changed, missing, and extra files on drift', () => {
  const parent = tempDir();
  try {
    const out = path.join(parent, 'plugin');
    publish({ root: ROOT, out });
    assert.deepStrictEqual(check({ root: ROOT, out }), { ok: true, drift: [] });
    fs.appendFileSync(path.join(out, 'skills', 'flow-guide', 'SKILL.md'), 'stale\n');
    fs.rmSync(path.join(out, '.antigravity-plugin', 'plugin.json'));
    fs.writeFileSync(path.join(out, 'stray.txt'), 'x');
    const result = check({ root: ROOT, out });
    assert.strictEqual(result.ok, false);
    assert.deepStrictEqual(result.drift, [
      'changed: skills/flow-guide/SKILL.md',
      'extra: stray.txt',
      'missing: .antigravity-plugin/plugin.json',
    ]);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('check: a missing output reports every file as missing', () => {
  const parent = tempDir();
  try {
    const result = check({ root: ROOT, out: path.join(parent, 'plugin') });
    assert.strictEqual(result.ok, false);
    assert.ok(result.drift.includes('missing: provenance.json'));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

run('portable-core-publish');
