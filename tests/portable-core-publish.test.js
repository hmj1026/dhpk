'use strict';

// build.js: merged file map, atomic publish, deterministic output, and --check drift.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const {
  buildPackageFiles, buildStacksFiles, check, main, mergeFiles, publish, publishAll, publishStacks,
} =require('../scripts/build/build');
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

test('build map: carries the Claude and Cursor extensions beside the AGY form', () => {
  const files = buildPackageFiles({ root: ROOT });
  assert.ok(files.has('com.anthropic.claude-code/hooks.json'), 'Claude extension hooks');
  assert.ok([...files.keys()].some((relative) => relative.startsWith('com.anthropic.claude-code/agents/')));
  assert.ok([...files.keys()].some((relative) => relative.startsWith('com.cursor/')), 'Cursor extension');
  assert.ok(files.has('.cursor-plugin/plugin.json'));
  assert.ok(files.has('.claude-plugin/plugin.json'));
});

test('merge: a path emitted by two builders fails loudly', () => {
  const file = { content: Buffer.from('x'), mode: 0o644 };
  assert.throws(() => mergeFiles(new Map([['a', file]]), new Map([['a', file]])), /a/);
});

test('stacks map: dependent package with its own receipt', () => {
  const files = buildStacksFiles({ root: ROOT });
  assert.ok(files.has('.claude-plugin/plugin.json'));
  const manifest = JSON.parse(files.get('.claude-plugin/plugin.json').content.toString('utf8'));
  assert.deepStrictEqual(manifest.dependencies, ['dhpk']);
  assert.strictEqual(JSON.parse(files.get('provenance.json').content.toString('utf8')).schema, 'dhpk.portable-core-stacks.v1');
  assert.deepStrictEqual([...files.keys()], [...files.keys()].sort());
});

test('publish: an empty output directory is not a foreign tree', () => {
  const out = tempDir();
  try {
    publish({ root: ROOT, out });
    assert.ok(fs.existsSync(path.join(out, 'provenance.json')));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('publish: a plugin tree is not accepted as a stacks tree', () => {
  const parent = tempDir();
  try {
    const out = path.join(parent, 'plugin');
    publish({ root: ROOT, out });
    assert.throws(() => publishStacks({ root: ROOT, out }), /not a generated/);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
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
    const stacksOut = path.join(parent, 'stacks');
    publishAll({ root: ROOT, out, stacksOut });
    assert.deepStrictEqual(check({ root: ROOT, out, stacksOut }), { ok: true, drift: [], stacksDrift: [] });
    fs.appendFileSync(path.join(out, 'skills', 'flow-guide', 'SKILL.md'), 'stale\n');
    fs.rmSync(path.join(out, '.antigravity-plugin', 'plugin.json'));
    fs.writeFileSync(path.join(out, 'stray.txt'), 'x');
    fs.appendFileSync(path.join(stacksOut, 'provenance.json'), ' ');
    const result = check({ root: ROOT, out, stacksOut });
    assert.strictEqual(result.ok, false);
    assert.deepStrictEqual(result.stacksDrift, ['changed: provenance.json']);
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
    const result = check({ root: ROOT, out: path.join(parent, 'plugin'), stacksOut: path.join(parent, 'stacks') });
    assert.strictEqual(result.ok, false);
    assert.ok(result.drift.includes('missing: provenance.json'));
    assert.ok(result.stacksDrift.includes('missing: provenance.json'));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('main --check: drift failure names the dist/ merge-conflict fix', () => {
  const lines = [];
  const code = main(['--check'], {
    check: () => ({ ok: false, drift: ['changed: provenance.json'], stacksDrift: [] }),
    error: (line) => lines.push(line),
  });
  const output = lines.join('\n');
  assert.strictEqual(code, 1);
  assert.match(output, /npm run gen:fixpoint/);
  assert.match(output, /conflict/);
  assert.match(output, /git checkout --theirs -- dist/);
  assert.match(output, /plugin changed: provenance\.json/);
});

test('build main: --help prints usage with the clean-tree and preview facts and exits 0', () => {
  const originalLog = console.log;
  const originalWrite = process.stdout.write;
  let output = '';
  process.stdout.write = (chunk) => { output += chunk; return true; };
  console.log = (...args) => { output += `${args.join(' ')}\n`; };
  let code;
  try { code = main(['--help']); } finally { process.stdout.write = originalWrite; console.log = originalLog; }
  assert.strictEqual(code, 0);
  assert.match(output, /usage: node scripts\/build\/build\.js \[--check\]/);
  assert.match(output, /publicationMode: preview/);
  assert.match(output, /releaseEligible: false/);
  assert.match(output, /RELEASE\.md/);
});

test('build main: unknown argument still fails with usage and exit 2', () => {
  const originalError = console.error;
  let output = '';
  console.error = (...args) => { output += `${args.join(' ')}\n`; };
  let code;
  try { code = main(['--bogus']); } finally { console.error = originalError; }
  assert.strictEqual(code, 2);
  assert.match(output, /unknown argument '--bogus'/);
});

test('check reads physical trees without staging, including cache descendants', () => {
  const parent = tempDir();
  const out = path.join(parent, 'plugin');
  const cache = path.join(out, '__pycache__');
  const original = fs.mkdtempSync;
  try {
    publishAll({ out, stacksOut: path.join(parent, 'stacks') });
    fs.mkdirSync(cache);
    fs.writeFileSync(path.join(cache, 'a.pyc'), '');
    fs.mkdtempSync = () => assert.fail('temporary build');
    assert.ok(check({ out }).ok);
    fs.mkdirSync(path.join(out, 'empty'));
    assert.deepStrictEqual(check({ out }).drift, ['extra: empty']);
    fs.symlinkSync(out, path.join(cache, 'link'));
    assert.throws(() => check({ out }), /symlink/);
    fs.unlinkSync(path.join(cache, 'link'));
    const alias = path.join(parent, 'alias');
    fs.symlinkSync(out, alias);
    assert.throws(() => check({ out: alias }), /symlink/);
  } finally {
    fs.mkdtempSync = original;
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

run('portable-core-publish');
