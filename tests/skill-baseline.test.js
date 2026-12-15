'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { verifyRootMatchesCommit } = require('../scripts/ci/skill-baseline');

function fixture(check) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baseline-'));
  const file = path.join(root, 'payload');
  const link = path.join(root, 'link');
  const git = (...args) => execFileSync('git', args, { cwd: root });
  try {
    git('init', '-q');
    fs.writeFileSync(file, 'data');
    fs.symlinkSync('payload', link);
    fs.writeFileSync(path.join(root, '測試\tline\nbreak'), Buffer.from([0, 255]));
    git('add', '.');
    git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture', '--no-gpg-sign');
    check({ root, file, link, verify: () => verifyRootMatchesCommit(root, root, 'HEAD') });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('one tree listing verifies files and symlinks regardless of executable bit', () => fixture(({ root, file, verify }) => {
  fs.chmodSync(file, 0o755);
  const trace = path.join(root, '.git', 'trace');
  const previous = process.env.GIT_TRACE;
  try {
    process.env.GIT_TRACE = trace;
    assert.ok(verify());
    const calls = fs.readFileSync(trace, 'utf8');
    assert.strictEqual(calls.match(/git ls-tree/g)?.length, 1);
    assert.doesNotMatch(calls, /git show/);
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = previous;
  }
}));

test('missing, extra and changed files', () => fixture(({ file, verify }) => {
  fs.unlinkSync(file);
  assert.throws(verify, /missing=payload; extra=none/);
  fs.writeFileSync(file, 'changed');
  fs.writeFileSync(file + '-extra', '');
  assert.throws(verify, /missing=none; extra=payload-extra/);
  fs.unlinkSync(file + '-extra');
  assert.throws(verify, /file payload does not match/);
}));

test('changed targets and identical bytes with the wrong type', () => fixture(({ file, link, verify }) => {
  fs.unlinkSync(link);
  fs.symlinkSync('other', link);
  assert.throws(verify, /file link does not match/);
  fs.unlinkSync(link);
  fs.writeFileSync(link, 'payload');
  assert.throws(verify, /file link does not match/);
  fs.unlinkSync(link);
  fs.symlinkSync('payload', link);
  fs.unlinkSync(file);
  fs.symlinkSync('data', file);
  assert.throws(verify, /file payload does not match/);
}));

run('skill-baseline');
