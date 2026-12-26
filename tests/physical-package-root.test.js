'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { assertPhysicalPackageRoot } = require('../scripts/lib/physical-package-root');

test('physical package staging rejects generated-bytecode symlinks that fingerprints ignore', () => {
  if (process.platform === 'win32') return;
  const root = fs.realpathSync(makeTempDir('dhpk-physical-root-'));
  fs.symlinkSync('/etc/hostname', path.join(root, 'leak.pyc'));
  assert.throws(() => assertPhysicalPackageRoot(root), /symlink/i);
  fs.rmSync(path.join(root, 'leak.pyc'));
  fs.mkdirSync(path.join(root, '__pycache__'));
  fs.symlinkSync('/etc/hostname', path.join(root, '__pycache__', 'leak.pyc'));
  assert.throws(() => assertPhysicalPackageRoot(root), /symlink/i);
});

test('a physical package root without links passes and returns its path', () => {
  const root = fs.realpathSync(makeTempDir('dhpk-physical-root-'));
  fs.writeFileSync(path.join(root, 'file.md'), 'text\n');
  assert.strictEqual(assertPhysicalPackageRoot(root), root);
});

run('physical-package-root');
