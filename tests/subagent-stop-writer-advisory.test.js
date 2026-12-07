'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { test, run, assert } = require('./_lib/tinytest');
const { ROOT, mkRepo, rmRepo, runHook } = require('./_lib/hookharness');

const HOOK = 'subagent-stop-writer-advisory.sh';
const ROLE_FILE = path.join(ROOT, 'scripts/hooks/_lib/writer-roles.txt');
const WRITER_ROLE_NAMES = ['fast-worker', 'tdd-guide', 'dhpk:fast-worker', 'dhpk:tdd-guide'];
const REAL_GIT = process.env.PATH.split(path.delimiter)
  .map((entry) => path.join(entry, 'git'))
  .find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());

function git(repo, args) {
  const result = spawnSync(REAL_GIT, ['-C', repo, ...args], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
}

function committedRepo() {
  const repo = mkRepo({ prefix: 'dhpk-writer-advisory-', gitConfig: true });
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base\n');
  git(repo, ['add', 'tracked.txt']);
  git(repo, ['commit', '-m', 'fixture']);
  return repo;
}

function makeGitShim({ unavailable = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-writer-advisory-bin-'));
  const log = path.join(dir, 'git.log');
  const body = unavailable
    ? '#!/bin/sh\nprintf "%s\\n" "$*" >> "$DHPK_TEST_GIT_LOG"\nexit 127\n'
    : '#!/bin/sh\nprintf "%s\\n" "$*" >> "$DHPK_TEST_GIT_LOG"\nexec "$DHPK_TEST_REAL_GIT" "$@"\n';
  const gitPath = path.join(dir, 'git');
  fs.writeFileSync(gitPath, body);
  fs.chmodSync(gitPath, 0o755);
  return { dir, log, env: {
    PATH: dir + path.delimiter + process.env.PATH,
    DHPK_TEST_GIT_LOG: log,
    DHPK_TEST_REAL_GIT: REAL_GIT,
  } };
}

function runAdvisory(repo, {
  role = 'dhpk:fast-worker',
  profile = 'standard',
  env = {},
  timeout = 5000,
} = {}) {
  return runHook(HOOK, {
    payload: { agent_type: role, cwd: repo },
    cwd: repo,
    projectDir: repo,
    profile,
    env,
    timeout,
  });
}

function assertAdvice(result, repo, changedCount) {
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stderr, '');
  const output = JSON.parse(result.stdout);
  assert.strictEqual(output.hookSpecificOutput.hookEventName, 'SubagentStop');
  const context = output.hookSpecificOutput.additionalContext;
  assert.ok(context.includes(repo), context);
  assert.match(context, new RegExp(changedCount + ' changed paths?'));
  assert.match(context, /have the writer commit/i);
  assert.match(context, /verify-handoff\.js --require-committed/);
}

function assertSilent(result) {
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, '');
  assert.strictEqual(result.stderr, '');
}

function assertOneStatusCall(logPath) {
  const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.strictEqual(calls.length, 1, 'the advisory should make only one Git call');
  assert.match(calls[0], /(^| )status( |$)/, calls[0]);
}

test('modified tracked file adds one additional-context advisory with the worktree and verifier command', () => {
  const repo = committedRepo();
  const shim = makeGitShim();
  try {
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'changed\n');
    const started = performance.now();
    const result = runAdvisory(repo, { env: shim.env });
    const elapsed = performance.now() - started;
    assertAdvice(result, repo, 1);
    assertOneStatusCall(shim.log);
    assert.ok(elapsed < 5000, 'hook exceeded its declared five-second SubagentStop budget');
  } finally {
    rmRepo(repo);
    fs.rmSync(shim.dir, { recursive: true, force: true });
  }
});

test('an untracked file adds the advisory', () => {
  const repo = committedRepo();
  try {
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'new\n');
    assertAdvice(runAdvisory(repo), repo, 1);
  } finally {
    rmRepo(repo);
  }
});

test('a clean worktree produces no output', () => {
  const repo = committedRepo();
  try {
    assertSilent(runAdvisory(repo));
  } finally {
    rmRepo(repo);
  }
});

test('a read-only role with a dirty worktree produces no output', () => {
  const repo = committedRepo();
  try {
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'changed\n');
    assertSilent(runAdvisory(repo, { role: 'dhpk:architect' }));
  } finally {
    rmRepo(repo);
  }
});

test('outside a Git worktree the hook exits successfully without output', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-writer-advisory-outside-'));
  try {
    fs.writeFileSync(path.join(directory, 'untracked.txt'), 'new\n');
    assertSilent(runAdvisory(directory));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('when Git is unavailable the hook exits successfully without output', () => {
  const repo = committedRepo();
  const shim = makeGitShim({ unavailable: true });
  try {
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'changed\n');
    assertSilent(runAdvisory(repo, { env: shim.env }));
  } finally {
    rmRepo(repo);
    fs.rmSync(shim.dir, { recursive: true, force: true });
  }
});

test('minimal profile suppresses the advisory before checking Git', () => {
  const repo = committedRepo();
  const shim = makeGitShim();
  try {
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'changed\n');
    assertSilent(runAdvisory(repo, { profile: 'minimal', env: shim.env }));
    assert.strictEqual(fs.existsSync(shim.log), false, 'minimal profile must exit before invoking Git');
  } finally {
    rmRepo(repo);
    fs.rmSync(shim.dir, { recursive: true, force: true });
  }
});

test('strict profile keeps the advisory enabled', () => {
  const repo = committedRepo();
  try {
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'changed\n');
    assertAdvice(runAdvisory(repo, { profile: 'strict' }), repo, 1);
  } finally {
    rmRepo(repo);
  }
});

test('the Bash write guard and advisory both read the single shared writer-role source', () => {
  const guard = fs.readFileSync(path.join(ROOT, 'scripts/hooks/_lib/command_worker_write.py'), 'utf8');
  const hook = fs.readFileSync(path.join(ROOT, 'scripts/hooks', HOOK), 'utf8');
  const roles = fs.readFileSync(ROLE_FILE, 'utf8').trim().split('\n');
  assert.match(guard, /writer-roles\.txt/);
  assert.match(hook, /writer-roles\.txt/);
  assert.deepStrictEqual(roles, WRITER_ROLE_NAMES);
});

run('subagent-stop-writer-advisory');
