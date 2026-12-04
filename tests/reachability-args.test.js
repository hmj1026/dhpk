'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { parseArgs, HELP, DEFAULT_MODELS, UsageError } = require('../benchmarks/reachability/lib/args');

test('defaults: claude host with the haiku judging model, leave-one-out n=5', () => {
  const o = parseArgs(['--mode', 'leave-one-out']);
  assert.strictEqual(o.host, 'claude');
  assert.strictEqual(o.model, 'haiku');
  assert.strictEqual(o.n, 5);
  assert.strictEqual(o.dryRun, false);
});

test('default judging models per host (issue 1731 Q31)', () => {
  assert.deepStrictEqual(DEFAULT_MODELS, { claude: 'haiku', cursor: 'composer-2.5', agy: 'gemini-4-hydrogen-low' });
  assert.strictEqual(parseArgs(['--host', 'cursor', '--mode', 'calibrate']).model, 'composer-2.5');
  assert.strictEqual(parseArgs(['--host', 'agy', '--mode', 'calibrate']).model, 'gemini-4-hydrogen-low');
});

test('parses every documented flag', () => {
  const o = parseArgs(['--host', 'agy', '--model', 'm1', '--arm-base', 'origin/develop', '--mode', 'compare', '--arm-compare', 'feature/x',
    '--tasks', 'M1,K5', '--n', '2', '--out', '/tmp/o', '--budget-usd', '12.5', '--dry-run']);
  assert.strictEqual(o.model, 'm1');
  assert.strictEqual(o.armBase, 'origin/develop');
  assert.strictEqual(o.armCompare, 'feature/x');
  assert.deepStrictEqual(o.tasks, ['M1', 'K5']);
  assert.strictEqual(o.n, 2);
  assert.strictEqual(o.out, '/tmp/o');
  assert.strictEqual(o.budgetUsd, 12.5);
  assert.strictEqual(o.dryRun, true);
});

test('--help returns the help flag and HELP names every option', () => {
  assert.strictEqual(parseArgs(['--help']).help, true);
  for (const flag of ['--host', '--model', '--arm-base', '--mode', '--tasks', '--n', '--out', '--budget-usd', '--dry-run']) {
    assert.ok(HELP.includes(flag), flag);
  }
});

test('--allow-out-in-repo is off by default and documented', () => {
  assert.strictEqual(parseArgs(['--mode', 'calibrate']).allowOutInRepo, false);
  assert.strictEqual(parseArgs(['--mode', 'calibrate', '--allow-out-in-repo']).allowOutInRepo, true);
  assert.ok(HELP.includes('--allow-out-in-repo'));
});

test('--allow-host-network is off by default and documented', () => {
  assert.strictEqual(parseArgs(['--mode', 'calibrate']).allowHostNetwork, false);
  assert.strictEqual(parseArgs(['--mode', 'calibrate', '--allow-host-network']).allowHostNetwork, true);
  assert.ok(HELP.includes('--allow-host-network'));
});

test('rejects bad input with UsageError', () => {
  const bad = [
    ['--host', 'codex', '--mode', 'calibrate'],
    ['--mode', 'bogus'],
    [],
    ['--mode', 'calibrate', '--n', '0'],
    ['--mode', 'calibrate', '--n', 'x'],
    ['--mode', 'calibrate', '--tasks', 'Z9'],
    ['--mode', 'compare'],
    ['--mode', 'calibrate', '--budget-usd', '-1'],
    ['--mode', 'calibrate', '--nope'],
    ['--mode', 'calibrate', '--model'],
  ];
  for (const argv of bad) assert.throws(() => parseArgs(argv), UsageError, argv.join(' '));
});

run('reachability-args');
