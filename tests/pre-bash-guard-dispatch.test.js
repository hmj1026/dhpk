'use strict';

// Coverage for pre-bash-dispatch.sh (PreToolUse Bash dispatcher): runs the
// core pre-bash-guard.sh first — any non-zero exit aborts the bash call
// immediately. With no active modules configured, the dispatcher's exit code
// mirrors the core guard exactly.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { OUTER_LIMIT_MS, CHILD_LIFETIME_MS, runUntilKilled } = require('./_lib/run-until-killed');
const { killRecorded } = require('./_lib/poll-until');
const { ROOT, mkRepo, rmRepo, runHook: runHookRaw } = require('./_lib/hookharness');
const { runRoleHook, statusChecker } = require('./_lib/pre-bash-guard-helpers');

const HOOK = 'pre-bash-dispatch.sh';

function runHook(command, cwd, env = {}, pluginRoot = ROOT) {
  return runHookRaw(HOOK, {
    payload: { tool_input: { command } },
    cwd: cwd || ROOT,
    projectDir: cwd || ROOT,
    pluginRoot,
    env,
    deleteEnv: ['DHPK_ACTIVE_MODULES', 'CLAUDE_PLUGIN_OPTION_MODULES'],
  });
}
const expectStatus = statusChecker(runHook);

for (const [name, command, status] of [
  ['dangerous command (rm -rf /home) is blocked (exit 2), core guard bubbles up', 'rm -rf /home', 2],
  ['safe command passes through (exit 0), no active modules', 'echo hello', 0],
]) {
  test(name, () => expectStatus(command, status));
}

test('dispatcher blocks git commit -n like --no-verify', () => {
  assert.match(expectStatus('git commit -n -m x', 2).stderr, /--no-verify/i);
});

for (const [name, command, status] of [
  ['.env write via redirection is blocked (exit 2), core guard bubbles up', 'echo SECRET=x > .env', 2],
  ['deep workspace path under /home still passes through the dispatcher', 'rm -rf /home/paul/projects/x/y', 0],
]) {
  test(name, () => expectStatus(command, status));
}

test('combined dispatcher preserves protected-branch commit block', () => {
  const repo = mkRepo({ prefix: 'dhpk-pre-bash-compose-' });
  try {
    spawnSync('git', ['branch', '-M', 'main'], { cwd: repo });
    const res = runHook('git commit -m guarded', repo, { DHPK_BRANCH_SAFETY: 'block' });
    assert.strictEqual(res.status, 2, res.stderr);
    assert.match(res.stderr, /branch-safety/i);
  } finally { rmRepo(repo); }
});

test('combined dispatcher preserves protected-branch commit block for fast-worker', () => {
  const repo = mkRepo({ prefix: 'dhpk-pre-bash-compose-worker-' });
  try {
    spawnSync('git', ['branch', '-M', 'main'], { cwd: repo });
    const res = runRoleHook('pre-bash-dispatch.sh', repo, 'dhpk:fast-worker', 'git commit -m guarded', { DHPK_BRANCH_SAFETY: 'block' });
    assert.strictEqual(res.status, 2, res.stderr);
    assert.match(res.stderr, /branch-safety/i);
  } finally { rmRepo(repo); }
});

test('active module pass hooks compose in order and a block stops later hooks', () => {
  const repo = mkRepo({ prefix: 'dhpk-pre-bash-module-repo-' });
  let pluginRoot;
  try {
    pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-pre-bash-module-plugin-'));
    const marker = path.join(pluginRoot, 'module-order.txt');
    fs.cpSync(path.join(ROOT, 'scripts', 'hooks'), path.join(pluginRoot, 'scripts', 'hooks'), { recursive: true });
    for (const hook of ['pre-bash-guard.sh', 'pretool-git-gate.sh']) {
      fs.writeFileSync(path.join(pluginRoot, 'scripts', 'hooks', hook),
        'echo "$0" >> "$DHPK_TEST_MARKER"\n');
    }
    const hooksDir = path.join(pluginRoot, 'modules', 'batch-probe', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    for (const [name, exitCode] of [['10-pass', 0], ['20-block', 2], ['30-unreachable', 0]]) {
      const label = name.split('-').slice(1).join('-');
      fs.writeFileSync(path.join(hooksDir, `pre-bash-${name}.sh`), `#!/usr/bin/env bash\nprintf '%s\\n' '${label}' >> "$DHPK_TEST_MARKER"\nexit ${exitCode}\n`);
    }

    // Run the copied dispatcher: modules resolve from the package that owns
    // the executing script, not from CLAUDE_PLUGIN_ROOT (ADR 0038).
    const res = runHookRaw(path.join(pluginRoot, 'scripts', 'hooks', HOOK), {
      payload: { tool_input: { command: 'pwd' } },
      cwd: repo,
      projectDir: repo,
      pluginRoot,
      env: {
        DHPK_ACTIVE_MODULES: 'batch-probe',
        DHPK_BRANCH_SAFETY: 'off',
        DHPK_TEST_MARKER: marker,
      },
      deleteEnv: ['DHPK_ACTIVE_MODULES', 'CLAUDE_PLUGIN_OPTION_MODULES'],
    });
    assert.strictEqual(res.status, 2, `expected active module block to bubble up: ${res.stderr}`);
    assert.deepStrictEqual(fs.readFileSync(marker, 'utf8').trim().split('\n'), ['pass', 'block']);
  } finally {
    rmRepo(repo);
    if (pluginRoot) fs.rmSync(pluginRoot, { recursive: true, force: true });
  }
});

test('module hook that exits without reading stdin does not turn a later block into SIGPIPE 141', () => {
  const repo = mkRepo({ prefix: 'dhpk-pre-bash-sigpipe-repo-' });
  let pluginRoot;
  try {
    pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-pre-bash-sigpipe-plugin-'));
    const marker = path.join(pluginRoot, 'module-order.txt');
    fs.cpSync(path.join(ROOT, 'scripts', 'hooks'), path.join(pluginRoot, 'scripts', 'hooks'), { recursive: true });
    const hooksDir = path.join(pluginRoot, 'modules', 'batch-probe', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    for (const [name, exitCode] of [['10-pass', 0], ['20-block', 2]]) {
      const label = name.split('-').slice(1).join('-');
      fs.writeFileSync(path.join(hooksDir, `pre-bash-${name}.sh`), `#!/usr/bin/env bash\nprintf '%s\\n' '${label}' >> "$DHPK_TEST_MARKER"\nexit ${exitCode}\n`);
    }

    // Payload above the 64 KiB pipe buffer: printf blocks, then gets SIGPIPE when
    // a stdin-ignoring child exits 0. The size sits in an ignored tool_input
    // field (a large `command` makes the core guard quadratic-slow, and the
    // harness env var caps at 128 KiB), so the command itself stays harmless.
    const res = runHookRaw(path.join(pluginRoot, 'scripts', 'hooks', HOOK), {
      payload: { tool_input: { command: 'echo active module composition', padding: 'a'.repeat(100 * 1024) } },
      cwd: repo,
      projectDir: repo,
      pluginRoot,
      env: {
        DHPK_ACTIVE_MODULES: 'batch-probe',
        DHPK_BRANCH_SAFETY: 'off',
        DHPK_TEST_MARKER: marker,
      },
      deleteEnv: ['DHPK_ACTIVE_MODULES', 'CLAUDE_PLUGIN_OPTION_MODULES'],
    });
    assert.strictEqual(res.status, 2, `expected module block (2), got ${res.status}: ${String(res.stderr).slice(0, 300)}`);
    assert.deepStrictEqual(fs.readFileSync(marker, 'utf8').trim().split('\n'), ['pass', 'block']);
  } finally {
    rmRepo(repo);
    if (pluginRoot) fs.rmSync(pluginRoot, { recursive: true, force: true });
  }
});

// The commit-gate envelope is derived from the module gate scripts: each
// run_with_timeout call costs its deadline plus _DHPK_TIMEOUT_GRACE seconds.
// Documented total: scripts/hooks/pre-bash-dispatch.sh and docs/hook-extension.md.
const DOCUMENTED_ENVELOPE_SECONDS = 1732;

function readScript(relative) {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

function scriptSeconds(text, name) {
  const match = text.match(new RegExp(
    `^${name}=(?:"\\$\\{[A-Z_]+:-\\$\\{[A-Z_]+:-(\\d+)\\}\\}"|"\\$\\{[A-Z_]+:-(\\d+)\\}"|(\\d+))\\s*$`,
    'm'
  ));
  assert.ok(match, `${name} not found`);
  return Number(match.slice(1).find(Boolean));
}

function occurrences(text, pattern) {
  return (text.match(pattern) || []).length;
}

// read(relative) returns script text; tests may override it to prove failure.
function deriveCommitGateEnvelope(read = readScript) {
  const grace = scriptSeconds(read('scripts/hooks/_lib/portable-timeout.sh'), '_DHPK_TIMEOUT_GRACE');
  const withGrace = (secs) => secs + grace;

  const js = read('modules/js/hooks/pre-commit-js-validation.sh');
  const jsTotal = withGrace(scriptSeconds(js, 'LINT_TIMEOUT_SECS'))
    + withGrace(scriptSeconds(js, 'TYPECHECK_TIMEOUT_SECS'));

  const php = read('modules/php-7.4/hooks/pre-commit-php-validation.sh');
  const phpTotal = ['CS_FIXER_TIMEOUT_SECS', 'PHPSTAN_TIMEOUT_SECS', 'PSALM_TIMEOUT_SECS']
    .reduce((sum, name) => sum + withGrace(scriptSeconds(php, name)), 0);

  // One path: xcodebuild or swift build, then its test phase; defaults from ${VAR:-N}.
  const swift = read('modules/xcode-tooling/hooks/pre-commit-swift-build.sh');
  const swiftTotal = withGrace(scriptSeconds(swift, 'BUILD_TIMEOUT_SECS'))
    + withGrace(scriptSeconds(swift, 'TEST_TIMEOUT_SECS'));

  // Python: ruff check + ruff format (2 run_tool calls), one typecheck call,
  // and two version probes (ruff, typecheck), each probe a run_with_timeout.
  const py = read('modules/python/hooks/pre-commit-python-validation.sh');
  const probe = scriptSeconds(read('modules/python/hooks/_lib/python-env.sh'), 'PY_TOOL_PROBE_SECS');
  const ruffCalls = occurrences(py, /run_tool "\$pdir" "\$RUFF_BIN" "\$RUFF_TIMEOUT_SECS"/g);
  const typecheckCalls = occurrences(py, /run_tool "\$pdir" "\$tcbin" "\$TYPECHECK_TIMEOUT_SECS"/g);
  const probeCalls = occurrences(py, /version probe timed out after \$\{PY_TOOL_PROBE_SECS\}s/g);
  assert.deepStrictEqual([ruffCalls, typecheckCalls, probeCalls], [2, 1, 2], 'python gate call counts changed');
  const pyTotal = ruffCalls * withGrace(scriptSeconds(py, 'RUFF_TIMEOUT_SECS'))
    + typecheckCalls * withGrace(scriptSeconds(py, 'TYPECHECK_TIMEOUT_SECS'))
    + probeCalls * withGrace(probe);

  return { js: jsTotal, python: pyTotal, swift: swiftTotal, php: phpTotal,
    total: jsTotal + pyTotal + swiftTotal + phpTotal };
}

test('commit-gate envelope derived from gate scripts matches the documented total', () => {
  const envelope = deriveCommitGateEnvelope();
  assert.deepStrictEqual(
    { js: envelope.js, python: envelope.python, swift: envelope.swift, php: envelope.php },
    { js: 212, python: 255, swift: 842, php: 423 }
  );
  assert.strictEqual(envelope.total, DOCUMENTED_ENVELOPE_SECONDS);
});

test('envelope derivation reacts to a raised gate deadline', () => {
  const bumped = (relative) => readScript(relative).replace('PSALM_TIMEOUT_SECS=240', 'PSALM_TIMEOUT_SECS=320');
  const envelope = deriveCommitGateEnvelope(bumped);
  assert.strictEqual(envelope.total, DOCUMENTED_ENVELOPE_SECONDS + 80);
});

test('Bash PreToolUse timeout stays strictly above the commit-gate envelope', () => {
  const { total } = deriveCommitGateEnvelope();
  const hooks = JSON.parse(readScript('hooks/hooks.json'));
  const bash = hooks.hooks.PreToolUse.find((entry) => entry.matcher === 'Bash').hooks[0];
  assert.ok(
    bash.timeout > total,
    `Bash hook timeout ${bash.timeout}s must exceed the commit-gate envelope ${total}s (margin ${bash.timeout - total}s)`
  );
  const dispatch = readScript('scripts/hooks/pre-bash-dispatch.sh');
  assert.match(dispatch, new RegExp(`\\(${total} seconds\\)`), 'dispatcher comment must state the envelope total');
});

test('Bash PreToolUse declares the 1800-second block ceiling', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks/hooks.json'), 'utf8'));
  const bash = hooks.hooks.PreToolUse.find((entry) => entry.matcher === 'Bash').hooks[0];
  assert.strictEqual(bash.timeout, 1800);
  assert.strictEqual(bash.onFailure, 'block');
  const edit = hooks.hooks.PreToolUse.find((entry) => String(entry.matcher).includes('Edit')).hooks[0];
  assert.strictEqual(edit.timeout, 5);
  assert.strictEqual(edit.onFailure, 'block');
  const stop = hooks.hooks.SubagentStop[0].hooks[0];
  assert.strictEqual(Object.prototype.hasOwnProperty.call(stop, 'timeout'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(stop, 'onFailure'), false);
  for (const relative of ['docs/hook-extension.md', 'docs/hook-extension.zh-TW.md']) {
    const text = fs.readFileSync(path.join(ROOT, relative), 'utf8');
    assert.match(text, /1800/, relative);
    assert.match(text, /1732/, relative);
    assert.match(text, /68 seconds|68 秒/, relative);
    assert.match(text, /2\.1\.295/, relative);
  }
});

test('a one-second stub blocks an outer timeout and stops the managed child', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-outer-timeout-'));
  const script = path.join(dir, 'sleep.sh');
  const pidFile = path.join(dir, 'pid');
  const pids = path.join(dir, 'pids');
  fs.writeFileSync(script, `#!/bin/sh\necho $$ >> '${pids}'\necho $$ > "$DHPK_STUB_PID"\nexec sleep ${CHILD_LIFETIME_MS / 1000}\n`);
  fs.chmodSync(script, 0o755);
  try {
    const { result: res } = runUntilKilled({
      limitMs: 1000,
      run: (limit) => {
        fs.rmSync(pidFile, { force: true });
        return spawnSync('bash', ['-c', `source "$PORTABLE_TIMEOUT_LIB"; run_with_timeout ${limit / 1000} "$DHPK_STUB"`], {
          env: {
            ...process.env,
            PORTABLE_TIMEOUT_LIB: path.join(ROOT, 'scripts/hooks/_lib/portable-timeout.sh'),
            DHPK_STUB: script,
            DHPK_STUB_PID: pidFile,
          },
          encoding: 'utf8',
          timeout: OUTER_LIMIT_MS,
        });
      },
      killed: (result) => result.status === 124,
      // The stub recorded its pid.
      reached: () => fs.existsSync(pidFile) && /^\d+\n$/.test(fs.readFileSync(pidFile, 'utf8')),
    });
    assert.strictEqual(res.status, 124, `${res.status} ${res.stderr}`);
    const pid = fs.readFileSync(pidFile, 'utf8').trim();
    const alive = spawnSync('kill', ['-0', pid]);
    if (alive.status === 0) spawnSync('kill', ['-9', pid]);
    assert.notStrictEqual(alive.status, 0, `stub ${pid} kept running`);
  } finally {
    killRecorded(pids);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pre-bash-dispatch reads one command_gate result and starts no hook of its own (#1409)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-shared-ci-'));
  const traceLog = path.join(dir, 'trace.log');
  const bashEnv = path.join(dir, 'env.sh');
  fs.writeFileSync(
    bashEnv,
    `exec 3>>${JSON.stringify(traceLog)}\nexport BASH_XTRACEFD=3\nPS4='+ \${BASH_SOURCE##*/}|\${FUNCNAME[0]:-}| '\nset -x\n`,
  );
  try {
    const command = "cat <<'EOF' &&\ngit commit --no-verify -m x\nEOF\ntrue";
    const res = spawnSync(
      'bash',
      [path.join(ROOT, 'scripts', 'hooks', 'pre-bash-dispatch.sh')],
      {
        input: JSON.stringify({ tool_input: { command } }),
        encoding: 'utf8',
        env: {
          ...process.env,
          CLAUDE_PLUGIN_ROOT: ROOT,
          BASH_ENV: bashEnv,
          DHPK_ACTIVE_MODULES: '',
        },
        timeout: 15000,
      },
    );
    assert.strictEqual(res.status, 0, res.stderr);
    const trace = fs.readFileSync(traceLog, 'utf8');
    const pythonGateCalls = trace.split('\n').filter((line) => line.includes('python3 ') && line.includes('command_gate.py'));
    const hookStarts = trace.split('\n').filter((line) => /bash \S*\/(pre-bash-guard|pretool-git-gate)\.sh/.test(line));
    assert.strictEqual(pythonGateCalls.length, 1, `expected command_gate.py once, got:\n${pythonGateCalls.join('\n')}`);
    assert.deepStrictEqual(hookStarts, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Longer than one argument or environment value of a new process can be on Linux (128 KiB).
test('pre-bash-dispatch judges a very long command by its content', () => {
  // Many words, because the gate takes seconds for one very long word.
  const filler = `echo "a" ${'x'.repeat(31).concat(' ').repeat(140 * 32)}`;
  // The project must have no settings: they could turn on a module whose hooks run after the gate.
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-long-command-'));
  try {
    for (const [command, status, reason] of [
      [filler, 0, /^$/],
      [`rm -rf / ; ${filler}`, 2, /\[bash-guard\] blocked: rm -rf/],
      [`git commit --no-verify -m x ; ${filler}`, 2, /\[bash-guard\] blocked: '--no-verify'/],
    ]) {
      const res = spawnSync('bash', [path.join(ROOT, 'scripts', 'hooks', 'pre-bash-dispatch.sh')], {
        input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8', timeout: 60000,
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_PROJECT_DIR: project, DHPK_ACTIVE_MODULES: '', CLAUDE_PLUGIN_OPTION_MODULES: '' },
      });
      const label = `${command.slice(0, 40)}: ${res.stderr.slice(0, 300)}`;
      assert.strictEqual(res.status, status, label);
      assert.match(res.stderr, reason, label);
    }
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('pre-bash-dispatch fails closed (exit 2) when the package root cannot be resolved', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-prebash-root-'));
  try {
    const hooks = path.join(base, 'my pkg', 'scripts', 'hooks');
    fs.mkdirSync(path.join(hooks, '_lib'), { recursive: true });
    const src = path.join(__dirname, '..', 'scripts', 'hooks');
    fs.copyFileSync(path.join(src, 'pre-bash-dispatch.sh'), path.join(hooks, 'pre-bash-dispatch.sh'));
    fs.copyFileSync(path.join(src, '_lib', 'plugin-root.sh'), path.join(hooks, '_lib', 'plugin-root.sh'));
    const res = spawnSync('bash', [path.join(hooks, 'pre-bash-dispatch.sh')], {
      input: JSON.stringify({ tool_input: { command: 'echo hi' } }), encoding: 'utf8', cwd: base,
    });
    assert.strictEqual(res.status, 2, res.stderr);
    assert.match(res.stderr, /\[pre-bash-dispatch\] cannot resolve dhpk package root; blocking/);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

run('pre-bash-guard-dispatch');
