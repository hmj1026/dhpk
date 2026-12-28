'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const os = require('node:os');

// --- cli help ---

const ROOT = path.join(__dirname, '..');
const DIRECTORY = path.join(ROOT, 'scripts', 'maintainer');
const MAINTAINER_SCRIPTS = fs.readdirSync(DIRECTORY)
  .filter((name) => name.endsWith('.js'))
  .sort();

function invoke(script, args) {
  return spawnSync(process.execPath, [path.join(DIRECTORY, script), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 15000,
  });
}

test('every maintainer JavaScript script prints non-empty help and exits successfully', () => {
  assert.ok(MAINTAINER_SCRIPTS.length > 0, 'expected maintainer JavaScript files');
  for (const script of MAINTAINER_SCRIPTS) {
    const result = invoke(script, ['--help']);
    assert.strictEqual(result.status, 0, `${script}: ${result.stderr}${result.stdout}`);
    assert.ok(result.stdout.trim().length > 0, `${script} printed empty help`);
  }
});

test('ci-watch, ci-failure and preflight modules print their verification-run usage when invoked directly', () => {
  for (const [script, subcommand] of [['ci-watch.js', 'ci-watch'], ['ci-failure.js', 'ci-failure'], ['delivery-preflight.js', 'preflight']]) {
    const help = invoke(script, ['--help']);
    assert.strictEqual(help.status, 0, `${script}: ${help.stderr}${help.stdout}`);
    assert.match(help.stdout, new RegExp(`node scripts/maintainer/verification-run\\.js ${subcommand}`));

    const invalid = invoke(script, ['--unexpected']);
    assert.strictEqual(invalid.status, 2, `${script}: ${invalid.stderr}${invalid.stdout}`);
    assert.strictEqual(invalid.stderr, help.stdout, `${script} should print the same usage on stderr`);
    assert.strictEqual(invalid.stdout, '');
  }
});

// --- guard session diff ---

const SCRIPT = path.join(ROOT, 'scripts', 'maintainer', 'guard-session-diff.js');

function makeFakeCheckout(dir, blockToken) {
  const hookDir = path.join(dir, 'scripts', 'hooks');
  fs.mkdirSync(hookDir, { recursive: true });
  fs.writeFileSync(
    path.join(hookDir, 'pre-bash-dispatch.sh'),
    `#!/usr/bin/env bash
payload="$(cat)"
if printf '%s' "$payload" | grep -qF '${blockToken}'; then
  echo "blocked ${blockToken}" >&2
  exit 2
fi
exit 0
`,
    { mode: 0o755 },
  );
}

test('--help exits 0 and prints usage', () => {
  const res = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes('--base'), res.stdout);
  assert.ok(res.stdout.includes('--head'), res.stdout);
});

test('reports newly blocked and newly allowed counts and samples on synthetic fixture', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-session-diff-'));
  try {
    const baseDir = path.join(tmp, 'base');
    const headDir = path.join(tmp, 'head');
    makeFakeCheckout(baseDir, 'OLD_BLOCK');
    makeFakeCheckout(headDir, 'NEW_BLOCK');

    const cmdFile = path.join(tmp, 'commands.jsonl');
    const lines = [
      JSON.stringify({ command: 'echo ok' }),
      JSON.stringify({ command: 'echo NEW_BLOCK 1' }),
      JSON.stringify({ command: 'echo NEW_BLOCK 2' }),
      JSON.stringify({ command: 'echo OLD_BLOCK 1' }),
    ];
    fs.writeFileSync(cmdFile, `${lines.join('\n')}\n`);

    const res = spawnSync(
      process.execPath,
      [SCRIPT, '--base', baseDir, '--head', headDir, '--input', cmdFile, '--json'],
      { encoding: 'utf8' },
    );
    assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
    const report = JSON.parse(res.stdout);
    assert.strictEqual(report.total, 4);
    assert.strictEqual(report.newlyBlockedCount, 2);
    assert.strictEqual(report.newlyAllowedCount, 1);
    assert.strictEqual(report.errorCount, 0);
    assert.strictEqual(report.newlyBlockedSamples.length, 2);
    assert.strictEqual(report.newlyAllowedSamples.length, 1);
    assert.ok(report.newlyBlockedSamples.some((s) => s.includes('NEW_BLOCK 1')));
    assert.ok(report.newlyAllowedSamples.some((s) => s.includes('OLD_BLOCK 1')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cleans up temp worktree when --input is missing and exits 2', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-session-diff-wt-'));
  try {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: repo });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
    spawnSync('git', ['add', 'README.md'], { cwd: repo });
    spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

    const res = spawnSync(
      process.execPath,
      [SCRIPT, '--base', 'HEAD', '--head', repo, '--input', path.join(tmp, 'nonexistent.jsonl')],
      { encoding: 'utf8' },
    );
    assert.strictEqual(res.status, 2, `expected exit 2, got ${res.status}\nstderr: ${res.stderr}`);
    const wtList = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' });
    assert.strictEqual(wtList.status, 0, wtList.stderr);
    const worktrees = wtList.stdout.trim().split('\n\n').filter(Boolean);
    assert.strictEqual(worktrees.length, 1, `expected no leftover worktrees, got:\n${wtList.stdout}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('counts only status 2 as blocked and reports other non-zero or null statuses as errors', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-session-diff-err-'));
  try {
    const baseDir = path.join(tmp, 'base');
    const headDir = path.join(tmp, 'head');
    makeFakeCheckout(baseDir, 'OLD_BLOCK');
    const headHooks = path.join(headDir, 'scripts', 'hooks');
    fs.mkdirSync(headHooks, { recursive: true });
    fs.writeFileSync(
      path.join(headHooks, 'pre-bash-dispatch.sh'),
      `#!/usr/bin/env bash
payload="$(cat)"
if printf '%s' "$payload" | grep -qF 'CRASH_IT'; then
  exit 1
fi
if printf '%s' "$payload" | grep -qF 'BLOCK_IT'; then
  exit 2
fi
exit 0
`,
      { mode: 0o755 },
    );

    const cmdFile = path.join(tmp, 'commands.jsonl');
    fs.writeFileSync(
      cmdFile,
      [
        JSON.stringify({ command: 'echo BLOCK_IT' }),
        JSON.stringify({ command: 'echo CRASH_IT' }),
      ].join('\n') + '\n',
    );

    const res = spawnSync(
      process.execPath,
      [SCRIPT, '--base', baseDir, '--head', headDir, '--input', cmdFile, '--json'],
      { encoding: 'utf8' },
    );
    assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
    const report = JSON.parse(res.stdout);
    assert.strictEqual(report.total, 2);
    assert.strictEqual(report.newlyBlockedCount, 1);
    assert.strictEqual(report.newlyAllowedCount, 0);
    assert.strictEqual(report.errorCount, 1);
    assert.strictEqual(report.errorSamples.length, 1);
    assert.ok(report.errorSamples[0].includes('CRASH_IT'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

run('maintainer-cli-help');
