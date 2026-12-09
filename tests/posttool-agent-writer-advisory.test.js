'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { test, run, assert } = require('./_lib/tinytest');
const { ROOT, mkRepo, rmRepo, runHook } = require('./_lib/hookharness');

const HOOK = 'posttool-agent-writer-advisory.sh';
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

function setProjectHookProfile(repo, profile) {
  const configDir = path.join(repo, '.claude');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'settings.local.json'), JSON.stringify({
    pluginConfigs: { 'dhpk@dhpk': { options: { hook_profile: profile } } },
  }));
  git(repo, ['add', '-f', '.claude/settings.local.json']);
  git(repo, ['commit', '-m', `set ${profile} hook profile`]);
}

function makeGitShim() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-writer-advisory-bin-'));
  const log = path.join(dir, 'git.log');
  const body = '#!/bin/sh\nprintf "GIT_OPTIONAL_LOCKS=%s %s\\n" "${GIT_OPTIONAL_LOCKS-unset}" "$*" >> "$DHPK_TEST_GIT_LOG"\nexec "$DHPK_TEST_REAL_GIT" "$@"\n';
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
  hookFile = HOOK,
  projectDir = repo,
  payloadCwd = repo,
  runInBackground = false,
  toolResponse,
  timeout = 5000,
} = {}) {
  return runHook(hookFile, {
    payload: {
      tool_input: { subagent_type: role, ...(runInBackground ? { run_in_background: true } : {}) },
      cwd: payloadCwd,
      ...(toolResponse === undefined ? {} : { tool_response: toolResponse }),
    },
    cwd: repo,
    projectDir,
    profile,
    env,
    timeout,
  });
}

function assertAdvice(result, repo, changedCount, role = 'dhpk:fast-worker') {
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stderr, '');
  const output = JSON.parse(result.stdout);
  assert.strictEqual(output.hookSpecificOutput.hookEventName, 'PostToolUse');
  const context = output.hookSpecificOutput.additionalContext;
  const changedPathLabel = changedCount === 1 ? 'path' : 'paths';
  assert.strictEqual(context, `[writer-advisory] Worktree '${repo}' has ${changedCount} uncommitted ${changedPathLabel} after writer '${role}' returned (changes may predate the writer). Review the diff; commit per this project's policy, then run node scripts/cli-dispatch/verify-handoff.js --require-committed.`);
  assert.match(context, /Review the diff; commit per this project's policy/i);
  assert.doesNotMatch(context, /commit the changes/i);
  assert.doesNotMatch(context, /subagent.*commit|commit.*subagent/i);
  assert.match(context, /verify-handoff\.js --require-committed/);
}

function assertSilent(result) {
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, '');
  assert.strictEqual(result.stderr, '');
}

function assertOneStatusCall(logPath, worktree) {
  const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.strictEqual(calls.length, 1, 'the advisory should make only one Git call');
  assert.match(calls[0], /^GIT_OPTIONAL_LOCKS=0 /, calls[0]);
  assert.ok(calls[0].includes(`-C ${worktree} status --porcelain=v1 --untracked-files=all`), calls[0]);
}

function copyHooksWithRoles(roles) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-writer-advisory-hooks-'));
  const hooksDir = path.join(root, 'scripts', 'hooks');
  fs.mkdirSync(path.dirname(hooksDir), { recursive: true });
  fs.cpSync(path.join(ROOT, 'scripts', 'hooks'), hooksDir, { recursive: true });
  fs.writeFileSync(path.join(hooksDir, '_lib', 'writer-roles.txt'), roles);
  return { root, hooksDir };
}

function executableFromPath(name) {
  for (const directory of process.env.PATH.split(path.delimiter)) {
    const candidate = path.join(directory, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return '';
}

function makeNoGitPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-writer-advisory-no-git-'));
  for (const name of ['bash', 'python3', 'jq', 'cat', 'dirname', 'basename', 'tr']) {
    const source = executableFromPath(name);
    if (name === 'jq' && !source) continue;
    assert.ok(source, `required executable ${name} was not found in the normal PATH`);
    fs.symlinkSync(source, path.join(dir, name));
  }
  assert.strictEqual(fs.existsSync(path.join(dir, 'git')), false);
  return dir;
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
    assertOneStatusCall(shim.log, repo);
  assert.ok(elapsed < 5000, 'hook exceeded its declared five-second PostToolUse budget');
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

test('multiple uncommitted paths are counted and pluralized', () => {
  const repo = committedRepo();
  try {
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'changed\n');
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'new\n');
    assertAdvice(runAdvisory(repo), repo, 2);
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

test('a background writer launch with a dirty worktree produces no output', () => {
  const repo = committedRepo();
  try {
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'changed\n');
    assertSilent(runAdvisory(repo, { runInBackground: true }));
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

test('when PATH has Bash, JSON tools, and coreutils but no Git the hook exits silently', () => {
  const repo = committedRepo();
  const noGitPath = makeNoGitPath();
  try {
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'changed\n');
    assertSilent(runAdvisory(repo, { env: { PATH: noGitPath } }));
  } finally {
    rmRepo(repo);
    fs.rmSync(noGitPath, { recursive: true, force: true });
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

test('the hook checks payload cwd for dirt and names that path when project root differs', () => {
  const project = committedRepo();
  const worktree = committedRepo();
  try {
    setProjectHookProfile(project, 'standard');
    const projectStatus = spawnSync(REAL_GIT, ['-C', project, 'status', '--porcelain'], { encoding: 'utf8' });
    assert.strictEqual(projectStatus.status, 0, projectStatus.stderr);
    assert.strictEqual(projectStatus.stdout, '');
    fs.writeFileSync(path.join(worktree, 'tracked.txt'), 'changed\n');
    const result = runAdvisory(worktree, { projectDir: project, payloadCwd: worktree });
    assertAdvice(result, worktree, 1);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.ok(!context.includes(project), context);
  } finally {
    rmRepo(project);
    rmRepo(worktree);
  }
});

test('the hook checks tool_response.worktreePath when it differs from a clean payload cwd', () => {
  const cwdRepo = committedRepo();
  const worktree = committedRepo();
  try {
    fs.writeFileSync(path.join(worktree, 'tracked.txt'), 'changed\n');
    const result = runAdvisory(cwdRepo, {
      payloadCwd: cwdRepo,
      toolResponse: { worktreePath: worktree },
    });
    assertAdvice(result, worktree, 1);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.ok(!context.includes(cwdRepo), context);
  } finally {
    rmRepo(cwdRepo);
    rmRepo(worktree);
  }
});

test('the hook accepts tool_response.worktree_path for an isolated worktree', () => {
  const cwdRepo = committedRepo();
  const worktree = committedRepo();
  try {
    fs.writeFileSync(path.join(worktree, 'tracked.txt'), 'changed\n');
    const result = runAdvisory(cwdRepo, {
      payloadCwd: cwdRepo,
      toolResponse: { worktree_path: worktree },
    });
    assertAdvice(result, worktree, 1);
  } finally {
    rmRepo(cwdRepo);
    rmRepo(worktree);
  }
});

test('minimal profile from CLAUDE_PROJECT_DIR silences advisory for another dirty payload cwd', () => {
  const project = committedRepo();
  const worktree = committedRepo();
  try {
    setProjectHookProfile(project, 'minimal');
    fs.writeFileSync(path.join(worktree, 'tracked.txt'), 'changed\n');
    assertSilent(runAdvisory(worktree, { projectDir: project, payloadCwd: worktree }));
  } finally {
    rmRepo(project);
    rmRepo(worktree);
  }
});

test('the hook and Bash guard classify roles identically after normalizing the shared role file', () => {
  const repo = committedRepo();
  const copied = copyHooksWithRoles('fast-worker\r\n\r\n  zz-writer  \r\n#comment-role\r\n');
      const hookFile = path.join(copied.hooksDir, HOOK);
  const guardFile = path.join(copied.hooksDir, 'pre-bash-guard.sh');
  try {
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'changed\n');
    for (const [role, isWriter] of [
      ['fast-worker', true],
      ['zz-writer', true],
      ['comment-role', false],
      ['outside-role', false],
    ]) {
      const hookResult = runAdvisory(repo, { role, hookFile, projectDir: repo });
      if (isWriter) assertAdvice(hookResult, repo, 1, role);
      else assertSilent(hookResult);

      const guardResult = runHook(guardFile, {
        payload: { agent_type: role, cwd: repo, tool_input: { command: 'printf x > tracked.txt' } },
        cwd: repo,
        projectDir: repo,
      });
      assert.strictEqual(guardResult.status, isWriter ? 2 : 0, `${role}: ${guardResult.stderr}`);
      if (isWriter) assert.match(guardResult.stderr, /Edit\/Write/);
      else assert.strictEqual(guardResult.stderr, '');
    }
  } finally {
    rmRepo(repo);
    fs.rmSync(copied.root, { recursive: true, force: true });
  }
});

run('posttool-agent-writer-advisory');
