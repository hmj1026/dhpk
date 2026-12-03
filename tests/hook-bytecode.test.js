'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { ensureHookBytecode } = require('./_lib/hook-bytecode');

function mkRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-hook-bytecode-'));
}

function mkLib(root, source) {
  const lib = path.join(root, 'scripts', 'hooks', '_lib');
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(lib, 'sample_mod.py'), source);
  return lib;
}

test('ensureHookBytecode skips a tree without scripts/hooks/_lib', () => {
  const root = mkRoot();
  try {
    assert.deepStrictEqual(ensureHookBytecode(root, process.env), { status: 'skipped' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureHookBytecode compiles _lib modules into __pycache__', () => {
  const root = mkRoot();
  try {
    const lib = mkLib(root, 'V = 1\n');
    assert.deepStrictEqual(ensureHookBytecode(root, process.env), { status: 'compiled' });
    const cache = path.join(lib, '__pycache__');
    const pycs = fs.readdirSync(cache).filter((n) => n.startsWith('sample_mod.') && n.endsWith('.pyc'));
    assert.strictEqual(pycs.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureHookBytecode output is invalidated by a source edit (checked-hash)', () => {
  const root = mkRoot();
  try {
    const lib = mkLib(root, 'V = 1\n');
    assert.strictEqual(ensureHookBytecode(root, process.env).status, 'compiled');
    fs.writeFileSync(path.join(lib, 'sample_mod.py'), 'V = 2\n');
    const out = spawnSync('python3', ['-B', '-c', 'import sample_mod; print(sample_mod.V)'], {
      cwd: lib,
      encoding: 'utf8',
    });
    assert.strictEqual(out.status, 0, out.stderr);
    assert.strictEqual(out.stdout.trim(), '2');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('hook-bytecode');
