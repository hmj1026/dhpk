'use strict';

// Coverage for scripts/statusline/statusline.sh — dhpk plugin statusline.
// Runs against a scratch git repo with HOME redirected to a scratch dir (no
// ~/.claude/statusline.sh there), so the "global rich statusline" branch is
// deterministically skipped and only the dhpk prefix line is asserted.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'statusline', 'statusline.sh');

function mkRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statusline-repo-'));
  spawnSync('git', ['init', '-q', dir]);
  spawnSync('git', ['-C', dir, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  spawnSync('git', ['-C', dir, '-c', 'user.email=t@t.test', '-c', 'user.name=test', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return dir;
}

function mkHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'statusline-home-'));
}

const PAYLOAD = JSON.stringify({
  model: { id: 'claude-sonnet-5' },
  cwd: '/some/project',
  context_window: {},
});

function runStatusline(repo, home, env = {}) {
  return spawnSync('bash', ['-c', `printf '%s' "$DHPK_PAYLOAD" | bash "${SCRIPT}"`], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, HOME: home, DHPK_PAYLOAD: PAYLOAD, CLAUDE_PLUGIN_OPTION_HOOK_PROFILE: 'standard', ...env },
  });
}

test('clean repo: prefix line reports branch, +0 staged, ~0 modified, profile', () => {
  const repo = mkRepo();
  const home = mkHome();
  try {
    const res = runStatusline(repo, home);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '[main] +0 ~0 | profile=standard');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('modified file is reflected in the ~N modified count', () => {
  const repo = mkRepo();
  const home = mkHome();
  try {
    fs.writeFileSync(path.join(repo, 'a.txt'), 'x');
    spawnSync('git', ['-C', repo, 'add', 'a.txt']);
    spawnSync('git', ['-C', repo, '-c', 'user.email=t@t.test', '-c', 'user.name=test', 'commit', '-q', '-m', 'add a']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'y');
    const res = runStatusline(repo, home);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '[main] +0 ~1 | profile=standard');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('staged file is reflected in the +N staged count', () => {
  const repo = mkRepo();
  const home = mkHome();
  try {
    fs.writeFileSync(path.join(repo, 'staged.txt'), 'staged\n');
    const add = spawnSync('git', ['-C', repo, 'add', 'staged.txt'], { encoding: 'utf8' });
    assert.strictEqual(add.status, 0, add.stderr);
    const res = runStatusline(repo, home);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '[main] +1 ~0 | profile=standard');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('each render uses one lock-free status for branch variants and file counts', () => {
  const home = mkHome();
  try {
    fs.writeFileSync(path.join(home, 'git'), [
      '#!/bin/sh', 'echo "$GIT_OPTIONAL_LOCKS $*" >> "$HOME/calls"',
      'printf "%s\\n" "$STATUS_OUTPUT"', 'exit "$RC"',
    ].join('\n'), { mode: 0o755 });
    for (const [header, branch] of [
      ['main...origin/main [ahead 1]', 'main'], ['HEAD (no branch)', '(detached)'],
      ['No commits yet on feat/a...origin/a', 'feat/a'], ['Initial commit on trunk', 'trunk'],
      ['', '(detached)'],
    ]) {
      const log = path.join(home, 'calls');
      fs.writeFileSync(log, '');
      const res = runStatusline(home, home, {
        PATH: home + path.delimiter + process.env.PATH, RC: header ? '0' : '128',
        STATUS_OUTPUT: '## ' + header + '\n?? other\n!! ignored\nMM both\nR  old -> new\n D gone',
      });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.strictEqual(fs.readFileSync(log, 'utf8'), '0 status --porcelain=v1 --branch --untracked-files=no\n');
      const counts = header ? '+2 ~2' : '+0 ~0';
      assert.strictEqual(res.stdout, '[' + branch + '] ' + counts + ' | profile=standard');
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('all seven unmerged index states with dirty files match both Git diffs in detached HEAD', () => {
  const repo = mkRepo();
  const home = mkHome();
  try {
    const git = (args, input) => execFileSync('git', args, { cwd: repo, input, encoding: 'utf8' }).trim();
    git(['checkout', '-q', '--detach']);
    const hash = git(['hash-object', '-w', '--stdin'], 'base\n');
    const entries = [];
    for (let mask = 1; mask <= 7; mask++) {
      const file = 'conflict-' + mask;
      fs.writeFileSync(path.join(repo, file), 'dirty\n');
      for (const stage of [1, 2, 3]) {
        if (mask & (1 << (stage - 1))) entries.push('100644 ' + hash + ' ' + stage + '\t' + file);
      }
    }
    git(['update-index', '--index-info'], entries.join('\n') + '\n');
    const count = (...args) => git(['diff', ...args, '--name-only']).split('\n').length;
    fs.writeFileSync(path.join(home, 'git'), '#!/bin/sh\necho hit >> "$HOME/calls"\nPATH="$ORIGINAL_PATH" exec git "$@"\n', { mode: 0o755 });
    const res = runStatusline(repo, home, {
      PATH: home + path.delimiter + process.env.PATH, ORIGINAL_PATH: process.env.PATH,
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '[(detached)] +' + count('--cached') + ' ~' + count() + ' | profile=standard');
    assert.strictEqual(fs.readFileSync(path.join(home, 'calls'), 'utf8'), 'hit\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('non-git render trims container names and matches exact Docker lines', () => {
  const home = mkHome();
  try {
    fs.writeFileSync(path.join(home, 'docker'), '#!/bin/sh\nprintf "web\\ndbX1\\napi\\n"\n', { mode: 0o755 });
    for (const [names, expected] of [[' web , , api\t,db.1 ', '2/3'], ['web,api', 'ok'], ['we', 'down']]) {
      const res = runStatusline(home, home, {
        PATH: home + path.delimiter + process.env.PATH, CLAUDE_PLUGIN_OPTION_DOCKER_CONTAINERS: names,
      });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.strictEqual(res.stdout, '[(detached)] +0 ~0 | docker:' + expected + ' | profile=standard');
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

run('statusline');
