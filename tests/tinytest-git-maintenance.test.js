'use strict';

// Issue #2435: a fixture commit must not leave background Git maintenance,
// which can write into the repository while the test removes it.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const TINYTEST = path.join(__dirname, '_lib', 'tinytest.js');
const GIT_CONFIG_ENTRY = /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/;

function withTempDir(check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-git-maintenance-'));
  try {
    check(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The Git configuration a test process has after it loaded the harness in the given environment.
function configUnderHarness(dir, extraEnv, ...gitArgs) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !GIT_CONFIG_ENTRY.test(key)));
  const script = `require(${JSON.stringify(TINYTEST)});
const { spawnSync } = require('node:child_process');
const result = spawnSync('git', ${JSON.stringify(gitArgs)}, { encoding: 'utf8' });
process.stdout.write(JSON.stringify({ status: result.status, stdout: result.stdout.trim(), count: process.env.GIT_CONFIG_COUNT }));`;
  return JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: dir, env: { ...env, ...extraEnv }, encoding: 'utf8' }));
}

test('a fixture commit starts no Git maintenance', () => withTempDir((dir) => {
  const root = path.join(dir, 'repo');
  const trace = path.join(dir, 'trace.jsonl');
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  fs.mkdirSync(root);
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'file'), 'x');
  git('add', 'file');
  git('commit', '-q', '--no-verify', '--no-gpg-sign', '-m', 'fixture');
  const children = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((event) => event.event === 'child_start')
    .map((event) => event.argv.join(' '));
  assert.deepStrictEqual(children.filter((command) => /\b(maintenance|gc)\b/.test(command)), []);
}));

test('the harness keeps the Git configuration entries that the environment already has', () => withTempDir((dir) => {
  const existing = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'kept' };
  assert.strictEqual(configUnderHarness(dir, existing, 'config', 'user.name').stdout, 'kept');
  assert.strictEqual(configUnderHarness(dir, existing, 'config', 'maintenance.auto').stdout, 'false');
  assert.strictEqual(configUnderHarness(dir, {}, 'config', 'gc.auto').stdout, '0');
}));

test('the harness leaves an invalid count for Git to report', () => withTempDir((dir) => {
  const result = configUnderHarness(dir, { GIT_CONFIG_COUNT: 'many' }, 'config', 'maintenance.auto');
  assert.strictEqual(result.count, 'many');
  assert.notStrictEqual(result.status, 0);
}));

run('tinytest-git-maintenance');
