'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { runHook: runHookRaw, mkRepo, rmRepo } = require('./_lib/hookharness');

const ROOT = path.join(__dirname, '..');
const COMMAND_GATE = path.join(ROOT, 'scripts', 'hooks', '_lib', 'command_gate.py');
const BASELINE_PATH = path.join(__dirname, 'fixtures', 'guard-benign-baseline.json');

function runDispatch(command, cwd = ROOT) {
  return runHookRaw('pre-bash-dispatch.sh', {
    cwd,
    payload: { cwd, tool_input: { command } },
    deleteEnv: ['DHPK_ALLOW_NO_VERIFY'],
  });
}

function runCommitRoots(command, cwd = ROOT, env = {}) {
  const payload = JSON.stringify({ cwd, tool_input: { command } });
  return spawnSync('python3', ['-I', '-S', COMMAND_GATE, '--mode', 'commit-roots', '--marker', 'commit'], {
    cwd,
    input: payload,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('destructive and bypass invariants are blocked through pre-bash-dispatch', () => {
  const mustBlock = [
    'cd ~ && rm -rf *',
    'cd ~ && rm -rf .',
    'cd ~/proj && rm -rf ..',
    'rm -rf ~/.',
    'rm -rf ~/proj/..',
    'env $(true) rm -rf /',
    'env $(true) git commit --no-verify',
  ];
  const repo = mkRepo({ gitConfig: true });
  try {
    for (const command of mustBlock) {
      const res = runDispatch(command, repo);
      assert.strictEqual(res.status, 2, `expected exit 2 for "${command}", got ${res.status}\nstderr: ${res.stderr}`);
    }
  } finally {
    rmRepo(repo);
  }
});

test('tilde git commit targets resolve to ~/proj work tree instead of unresolved', () => {
  const fakeHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-home-')));
  const projDir = path.join(fakeHome, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: projDir });
  const repo = mkRepo({ gitConfig: true });
  try {
    for (const command of ['cd ~/proj && git commit -m x', 'git -C ~/proj commit -m x']) {
      const res = runCommitRoots(command, repo, { HOME: fakeHome });
      assert.strictEqual(res.status, 0, `expected exit 0 for "${command}", got ${res.status}\nstderr: ${res.stderr}`);
      const roots = res.stdout.trim().split('\n').filter(Boolean);
      assert.ok(roots.includes(projDir), `expected "${command}" to resolve to ${projDir}, got ${JSON.stringify(roots)}`);
    }
  } finally {
    rmRepo(repo);
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('benign real-session baseline commands remain allowed', () => {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const repo = mkRepo({ gitConfig: true });
  try {
    for (const entry of baseline) {
      const res = runDispatch(entry.command, repo);
      assert.strictEqual(
        res.status,
        0,
        `benign baseline "${entry.name}" (${entry.command}) was blocked (exit ${res.status}): ${res.stderr}`,
      );
    }
  } finally {
    rmRepo(repo);
  }
});

run('guard-cross-regression');
