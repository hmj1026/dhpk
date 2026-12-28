'use strict';

// The shared Python process of tests/_lib/python-cases.js must report what a
// new interpreter for each snippet would report.

const os = require('node:os');
const { test, run, assert } = require('./_lib/tinytest');
const { pythonCases } = require('./_lib/python-cases');

const runCase = pythonCases(os.tmpdir(), 'import sys\nseen = []');

test('a snippet gets its input unchanged and returns its stdout', () => {
  const input = 'a\r\n\u00e9\u0000 "quoted"\n';
  assert.strictEqual(runCase('sys.stdout.write(sys.stdin.read())', input), input);
});

test('a reply longer than one pipe buffer arrives whole', () => {
  assert.strictEqual(runCase('sys.stdout.write(sys.stdin.read() * 2)', 'x'.repeat(200000)).length, 400000);
});

test('a snippet does not see the state that an earlier one left', () => {
  assert.strictEqual(runCase('seen.append(1); print(len(seen))'), '1\n');
  assert.strictEqual(runCase('seen.append(1); print(len(seen))'), '1\n');
});

test('a failed, exiting or killed snippet throws and the next one still runs', () => {
  assert.throws(() => runCase('raise ValueError("planted")'), /ValueError: planted/);
  assert.throws(() => runCase('sys.exit(0)'), /SystemExit/);
  assert.throws(() => runCase('import os; sys.stdout.write("1"); os.close(1)'), /status 256/);
  assert.throws(() => runCase('import os, signal; os.kill(os.getpid(), signal.SIGKILL)'), /status 9/);
  assert.strictEqual(runCase('print("ok")'), 'ok\n');
});

test('a prelude that fails throws instead of waiting', () => {
  const broken = pythonCases(os.tmpdir(), 'raise SystemExit(3)');
  assert.throws(() => broken('print(1)'), /ended without a reply|EPIPE/);
});

run('python-cases');
