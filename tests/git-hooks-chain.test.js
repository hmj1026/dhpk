'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { GH_HOST, ghEnvironment, ghSync, ghAsync, restPages } = require('../scripts/lib/gh');

// --- git hooks chain ---

const ROOT = path.join(__dirname, '..');
const INSTALLER = path.join(ROOT, 'scripts', 'git-hooks', 'install.sh');
const RUNNER = path.join(ROOT, 'scripts', 'git-hooks', 'pre-commit');

function git(repo, args, env = {}) {
  const result = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 15000,
  });
  if (result.error) throw result.error;
  return result;
}

function mustGit(repo, args, env = {}) {
  const result = git(repo, args, env);
  assert.strictEqual(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function writeFile(file, contents, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  fs.chmodSync(file, mode);
}

function makeFixture(repoName = 'repo') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-git-hooks-')));
  const repo = path.join(root, repoName);
  const home = path.join(root, 'home');
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  mustGit(repo, ['init', '-q'], env);
  mustGit(repo, ['config', 'user.name', 'Git Hook Test'], env);
  mustGit(repo, ['config', 'user.email', 'git-hooks@example.invalid'], env);
  for (const file of ['pre-commit', 'install.sh']) {
    const source = file === 'pre-commit' ? RUNNER : INSTALLER;
    const target = path.join(repo, 'scripts', 'git-hooks', file);
    if (!fs.existsSync(source)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    fs.chmodSync(target, 0o755);
  }
  return { root, repo, home, env };
}

function withFixture(callback, repoName = 'repo') {
  const fixture = makeFixture(repoName);
  try {
    return callback(fixture);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
}

function install(repo, env) {
  return spawnSync('sh', ['scripts/git-hooks/install.sh', 'install'], {
    cwd: repo,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 15000,
  });
}

function uninstall(repo, env) {
  return spawnSync('sh', ['scripts/git-hooks/install.sh', 'uninstall'], {
    cwd: repo,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 15000,
  });
}

function stage(repo, relativePath, env) {
  writeFile(path.join(repo, relativePath), 'staged\n');
  mustGit(repo, ['add', '--', relativePath], env);
}

function commit(repo, env, pathValue = '/bin:/usr/bin') {
  return spawnSync('git', ['-C', repo, 'commit', '-m', 'fixture'], {
    encoding: 'utf8',
    env: { ...process.env, ...env, PATH: pathValue },
    timeout: 15000,
  });
}

function hookScript(body) {
  return `#!/bin/sh\n${body}\n`;
}

test('runner executes executable checks in sorted order with staged paths on stdin without Node', () => withFixture(({ repo, env }) => {
  const outputDir = path.join(repo, 'outputs');
  fs.mkdirSync(outputDir, { recursive: true });
  const order = path.join(outputDir, 'order.txt');
  const checkDir = path.join(repo, '.githooks', 'pre-commit.d');
  writeFile(path.join(checkDir, '20-second'), hookScript(
    `printf 'second\\n' >> "$ORDER_LOG"\nwhile IFS= read -r line; do printf '%s\\n' "$line"; done > "$OUTPUT_DIR/second.txt"`,
  ), 0o755);
  writeFile(path.join(checkDir, '10-first'), hookScript(
    `printf 'first\\n' >> "$ORDER_LOG"\nwhile IFS= read -r line; do printf '%s\\n' "$line"; done > "$OUTPUT_DIR/first.txt"`,
  ), 0o755);
  stage(repo, 'src/file with spaces.txt', env);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);

  const res = commit(repo, { ...env, ORDER_LOG: order, OUTPUT_DIR: outputDir });
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.strictEqual(fs.readFileSync(order, 'utf8'), 'first\nsecond\n');
  assert.strictEqual(fs.readFileSync(path.join(outputDir, 'first.txt'), 'utf8'), 'src/file with spaces.txt\n');
  assert.strictEqual(fs.readFileSync(path.join(outputDir, 'second.txt'), 'utf8'), 'src/file with spaces.txt\n');
}));

test('a failing check identifies itself and prevents the commit', () => withFixture(({ repo, env }) => {
  const checkDir = path.join(repo, '.githooks', 'pre-commit.d');
  writeFile(path.join(checkDir, '30-failing-check'), hookScript('exit 7'), 0o755);
  stage(repo, 'src/rejected.txt', env);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);

  const res = commit(repo, env);
  assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(`${res.stdout}\n${res.stderr}`, /30-failing-check/);
  assert.strictEqual(mustGit(repo, ['status', '--porcelain'], env).includes('src/rejected.txt'), true);
}));

test('runner rejects a symlinked checks directory before running an outside check', () => withFixture(({ repo, env, root }) => {
  const outsideDir = path.join(root, 'outside-checks');
  const marker = path.join(root, 'outside-check-ran');
  writeFile(path.join(outsideDir, '10-outside'), hookScript('printf ran > "$OUTSIDE_MARKER"'), 0o755);
  fs.mkdirSync(path.join(repo, '.githooks'), { recursive: true });
  fs.symlinkSync(outsideDir, path.join(repo, '.githooks', 'pre-commit.d'), 'dir');
  stage(repo, 'src/symlinked-directory.txt', env);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);

  const res = commit(repo, { ...env, OUTSIDE_MARKER: marker });
  assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(`${res.stdout}\n${res.stderr}`, /symlink|symbolic|unsafe/i);
  assert.strictEqual(fs.existsSync(marker), false);
}));

test('runner rejects a symlinked check entry before running its outside target', () => withFixture(({ repo, env, root }) => {
  const outside = path.join(root, 'outside-check');
  const marker = path.join(root, 'outside-check-ran');
  writeFile(outside, hookScript('printf ran > "$OUTSIDE_MARKER"'), 0o755);
  const checkDir = path.join(repo, '.githooks', 'pre-commit.d');
  fs.mkdirSync(checkDir, { recursive: true });
  fs.symlinkSync(outside, path.join(checkDir, '10-outside'));
  stage(repo, 'src/symlinked-entry.txt', env);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);

  const res = commit(repo, { ...env, OUTSIDE_MARKER: marker });
  assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(`${res.stdout}\n${res.stderr}`, /symlink|symbolic|unsafe/i);
  assert.strictEqual(fs.existsSync(marker), false);
}));

test('runner executes hidden executable checks in sorted order', () => withFixture(({ repo, env, root }) => {
  const order = path.join(root, 'hidden-check-order.txt');
  const checkDir = path.join(repo, '.githooks', 'pre-commit.d');
  writeFile(path.join(checkDir, '10-visible'), hookScript('printf "visible\\n" >> "$CHECK_ORDER"'), 0o755);
  writeFile(path.join(checkDir, '.05-hidden'), hookScript('printf "hidden\\n" >> "$CHECK_ORDER"'), 0o755);
  stage(repo, 'src/hidden-check.txt', env);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);

  const res = commit(repo, { ...env, CHECK_ORDER: order });
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.strictEqual(fs.readFileSync(order, 'utf8'), 'hidden\nvisible\n');
}));

test('runner rejects a hidden symlink check before running its outside target', () => withFixture(({ repo, env, root }) => {
  const outside = path.join(root, 'outside-hidden-check');
  const marker = path.join(root, 'outside-hidden-check-ran');
  writeFile(outside, hookScript('printf ran > "$OUTSIDE_MARKER"'), 0o755);
  const checkDir = path.join(repo, '.githooks', 'pre-commit.d');
  fs.mkdirSync(checkDir, { recursive: true });
  fs.symlinkSync(outside, path.join(checkDir, '.10-outside'));
  stage(repo, 'src/hidden-symlink-entry.txt', env);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);

  const res = commit(repo, { ...env, OUTSIDE_MARKER: marker });
  assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(`${res.stdout}\n${res.stderr}`, /symlink|symbolic|unsafe/i);
  assert.strictEqual(fs.existsSync(marker), false);
}));

test('runner rejects staged paths with newlines instead of splitting them for checks', () => withFixture(({ repo, env, root }) => {
  const marker = path.join(root, 'check-ran');
  const checkDir = path.join(repo, '.githooks', 'pre-commit.d');
  writeFile(path.join(checkDir, '10-record'), hookScript('printf ran > "$CHECK_MARKER"'), 0o755);
  stage(repo, 'src/file\nwith-newline.txt', env);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);

  const res = commit(repo, { ...env, CHECK_MARKER: marker });
  assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(`${res.stdout}\n${res.stderr}`, /newline|unsupported/i);
  assert.strictEqual(fs.existsSync(marker), false);
}));

test('installer preserves a repository root ending in a newline', () => withFixture(({ repo, env }) => {
  stage(repo, 'src/repository-path.txt', env);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);

  const res = commit(repo, env);
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
}, 'repo\n'));

function hooksDirOf(repo, env) {
  return path.resolve(repo, mustGit(repo, ['rev-parse', '--git-common-dir'], env), 'hooks');
}

function snapshotDir(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => !name.endsWith('.sample'))
    .sort()
    .map((name) => {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) return `${name} -> ${fs.readlinkSync(file)}`;
      if (stat.isDirectory()) return `${name}/`;
      return `${name} ${(stat.mode & 0o777).toString(8)} ${fs.readFileSync(file, 'utf8')}`;
    });
}

function localConfig(repo, env) {
  return git(repo, ['config', '--local', '--list', '--null'], env).stdout;
}

function runInstaller(installerPath, repo, env) {
  return spawnSync('sh', [installerPath, 'install'], {
    cwd: repo,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 15000,
  });
}

const PREVIOUS_NAME = 'pre-commit.agentsafety-previous';

test('installer refuses a runner directory whose path contains a newline and writes no hook', () => withFixture(({ repo, env }) => {
  const runnerDir = path.join(repo, 'scripts', 'git-hooks');
  const newlineRunnerDir = `${runnerDir}\n`;
  fs.renameSync(runnerDir, newlineRunnerDir);
  const hooksDir = hooksDirOf(repo, env);
  const before = snapshotDir(hooksDir);

  const installed = runInstaller(path.join(newlineRunnerDir, 'install.sh'), repo, env);
  assert.notStrictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  assert.match(installed.stderr, /newline/i);
  assert.deepStrictEqual(snapshotDir(hooksDir), before);
}));

test('an existing default hook is chained, and its failure rejects commit while preserving args and stdin', () => withFixture(({ repo, env, root }) => {
  const marker = path.join(root, 'old-hook.txt');
  const hooksDir = hooksDirOf(repo, env);
  const hookPath = path.join(hooksDir, 'pre-commit');
  const previousPath = path.join(hooksDir, PREVIOUS_NAME);
  const oldHook = hookScript(
    `printf '%s\\n' "$#" "$1" "$2" > "$HOOK_MARKER.args"\nIFS= read -r line || line=EOF\nprintf '%s\\n' "$line" > "$HOOK_MARKER.stdin"\nprintf 'old hook rejected commit\\n' >&2\nexit 23`,
  );
  writeFile(hookPath, oldHook, 0o755);
  stage(repo, 'src/blocked.txt', env);
  const installed = install(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  assert.ok(installed.stdout.includes(previousPath), installed.stdout);
  assert.strictEqual(fs.readFileSync(previousPath, 'utf8'), oldHook);
  assert.notStrictEqual(fs.readFileSync(hookPath, 'utf8'), oldHook);

  const commitResult = commit(repo, { ...env, HOOK_MARKER: marker });
  assert.notStrictEqual(commitResult.status, 0, `${commitResult.stdout}\n${commitResult.stderr}`);
  assert.ok(fs.readFileSync(marker + '.args', 'utf8').startsWith('0\n'));
  assert.ok(`${commitResult.stdout}\n${commitResult.stderr}`.includes('old hook rejected commit'));

  const direct = spawnSync('/bin/sh', [hookPath, 'arg one', 'second'], {
    cwd: repo,
    input: 'forwarded input\n',
    encoding: 'utf8',
    env: { ...process.env, ...env, HOOK_MARKER: marker },
  });
  assert.strictEqual(direct.status, 23, `${direct.stdout}\n${direct.stderr}`);
  assert.strictEqual(fs.readFileSync(marker + '.args', 'utf8'), '2\narg one\nsecond\n');
  assert.strictEqual(fs.readFileSync(marker + '.stdin', 'utf8'), 'forwarded input\n');
}));

test('install changes no git config, is idempotent, and does not chain its own shim', () => withFixture(({ repo, env, root }) => {
  const marker = path.join(root, 'old-hook.txt');
  const hooksDir = hooksDirOf(repo, env);
  writeFile(path.join(hooksDir, 'pre-commit'), hookScript('printf "old\\n" >> "$HOOK_MARKER"'), 0o755);
  stage(repo, 'src/idempotent.txt', env);
  const configBefore = localConfig(repo, env);

  const first = install(repo, env);
  assert.strictEqual(first.status, 0, `${first.stdout}\n${first.stderr}`);
  const hooksAfterFirst = snapshotDir(hooksDir);
  const second = install(repo, env);
  assert.strictEqual(second.status, 0, `${second.stdout}\n${second.stderr}`);
  assert.deepStrictEqual(snapshotDir(hooksDir), hooksAfterFirst);
  assert.strictEqual(localConfig(repo, env), configBefore);
  assert.notStrictEqual(git(repo, ['config', '--get', 'core.hooksPath'], env).status, 0);

  const res = commit(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'old\n');
}));

test('uninstall removes the shim and restores the previous hook', () => withFixture(({ repo, env, root }) => {
  const marker = path.join(root, 'restored-hook.txt');
  const hooksDir = hooksDirOf(repo, env);
  writeFile(path.join(hooksDir, 'pre-commit'), hookScript('printf "restored\\n" >> "$HOOK_MARKER"'), 0o755);
  const hooksBefore = snapshotDir(hooksDir);
  stage(repo, 'src/uninstall.txt', env);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  assert.notDeepStrictEqual(snapshotDir(hooksDir), hooksBefore);

  const removed = uninstall(repo, env);
  assert.strictEqual(removed.status, 0, `${removed.stdout}\n${removed.stderr}`);
  assert.deepStrictEqual(snapshotDir(hooksDir), hooksBefore);
  const res = commit(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'restored\n');

  const again = uninstall(repo, env);
  assert.strictEqual(again.status, 0, `${again.stdout}\n${again.stderr}`);
  assert.match(again.stdout, /No managed/);
  assert.deepStrictEqual(snapshotDir(hooksDir), hooksBefore);
}));

test('a non-executable previous hook is kept, not run, and restored by uninstall', () => withFixture(({ repo, env, root }) => {
  const marker = path.join(root, 'ignored-hook.txt');
  const hooksDir = hooksDirOf(repo, env);
  writeFile(path.join(hooksDir, 'pre-commit'), hookScript('printf "ran\\n" >> "$HOOK_MARKER"'), 0o644);
  const hooksBefore = snapshotDir(hooksDir);
  stage(repo, 'src/ignored-hook.txt', env);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);

  const res = commit(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.strictEqual(fs.existsSync(marker), false);
  const removed = uninstall(repo, env);
  assert.strictEqual(removed.status, 0, `${removed.stdout}\n${removed.stderr}`);
  assert.deepStrictEqual(snapshotDir(hooksDir), hooksBefore);
}));

test('installer refuses when core.hooksPath is set and changes nothing', () => {
  for (const scope of ['local relative', 'global absolute', 'local with newline']) {
    withFixture(({ repo, env, root }) => {
      const marker = path.join(root, 'custom-hook.txt');
      let customDir = path.join(repo, 'team-hooks');
      let scopeFlag = '--local';
      let value = 'team-hooks';
      if (scope === 'global absolute') {
        customDir = path.join(root, 'global-hooks');
        scopeFlag = '--global';
        value = customDir;
      } else if (scope === 'local with newline') {
        customDir = `${path.join(repo, 'prior-hooks')}\n`;
        value = customDir;
      }
      writeFile(path.join(customDir, 'pre-commit'), hookScript('printf "custom\\n" >> "$HOOK_MARKER"'), 0o755);
      mustGit(repo, ['config', scopeFlag, 'core.hooksPath', value], env);
      stage(repo, 'src/custom-hooks-path.txt', env);
      const hooksDir = hooksDirOf(repo, env);
      const before = [localConfig(repo, env), snapshotDir(hooksDir), snapshotDir(customDir)];

      const installed = install(repo, env);
      assert.notStrictEqual(installed.status, 0, `${scope}: ${installed.stdout}\n${installed.stderr}`);
      assert.match(installed.stderr, /core\.hooksPath/, scope);
      assert.deepStrictEqual([localConfig(repo, env), snapshotDir(hooksDir), snapshotDir(customDir)], before, scope);

      const res = commit(repo, { ...env, HOOK_MARKER: marker });
      assert.strictEqual(res.status, 0, `${scope}: ${res.stdout}\n${res.stderr}`);
      assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'custom\n', scope);
    });
  }
});

test('installer refuses a symlinked runner and writes no hook', () => withFixture(({ repo, env, root }) => {
  const outside = path.join(root, 'outside-runner');
  const marker = path.join(root, 'outside-runner-ran');
  writeFile(outside, hookScript('printf ran > "$OUTSIDE_MARKER"'), 0o755);
  const runner = path.join(repo, 'scripts', 'git-hooks', 'pre-commit');
  fs.rmSync(runner);
  fs.symlinkSync(outside, runner);
  stage(repo, 'src/symlinked-runner.txt', env);
  const hooksDir = hooksDirOf(repo, env);
  const before = snapshotDir(hooksDir);

  const installed = install(repo, env);
  assert.notStrictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  assert.match(installed.stderr, /symbolic link|symlink/i);
  assert.deepStrictEqual(snapshotDir(hooksDir), before);
  const res = commit(repo, { ...env, OUTSIDE_MARKER: marker });
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.strictEqual(fs.existsSync(marker), false);
}));

test('shim refuses a runner that became a symlink after install before running its target', () => withFixture(({ repo, env, root }) => {
  const outside = path.join(root, 'outside-runner');
  const marker = path.join(root, 'outside-runner-ran');
  writeFile(outside, hookScript('printf ran > "$OUTSIDE_MARKER"'), 0o755);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  const runner = path.join(repo, 'scripts', 'git-hooks', 'pre-commit');
  fs.rmSync(runner);
  fs.symlinkSync(outside, runner);
  stage(repo, 'src/runner-swapped.txt', env);

  const res = commit(repo, { ...env, OUTSIDE_MARKER: marker });
  assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(`${res.stdout}\n${res.stderr}`, /symbolic link|symlink/i);
  assert.strictEqual(fs.existsSync(marker), false);
}));

test('shim refuses a runner directory reached through a symlink before running its target', () => withFixture(({ repo, env, root }) => {
  const outsideDir = path.join(root, 'outside-runner-dir');
  const marker = path.join(root, 'outside-runner-ran');
  writeFile(path.join(outsideDir, 'pre-commit'), hookScript('printf ran > "$OUTSIDE_MARKER"'), 0o755);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  const runnerDir = path.join(repo, 'scripts', 'git-hooks');
  fs.renameSync(runnerDir, `${runnerDir}.real`);
  fs.symlinkSync(outsideDir, runnerDir, 'dir');
  stage(repo, 'src/runner-dir-swapped.txt', env);

  const res = commit(repo, { ...env, OUTSIDE_MARKER: marker });
  assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(`${res.stdout}\n${res.stderr}`, /symbolic link|symlink/i);
  assert.strictEqual(fs.existsSync(marker), false);
}));

test('shim refuses the commit when the runner is missing from the checkout', () => withFixture(({ repo, env }) => {
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  fs.rmSync(path.join(repo, 'scripts'), { recursive: true, force: true });
  stage(repo, 'src/no-runner.txt', env);

  const res = commit(repo, env);
  assert.notStrictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(`${res.stdout}\n${res.stderr}`, /missing/i);
}));

test('install keeps other hook names dispatching and does not activate executables in the runner directory', () => withFixture(({ repo, env, root }) => {
  const defaultMarker = path.join(root, 'default-commit-msg-ran');
  const trackedMarker = path.join(root, 'tracked-dir-commit-msg-ran');
  const hooksDir = hooksDirOf(repo, env);
  writeFile(path.join(hooksDir, 'commit-msg'), hookScript('printf ran > "$DEFAULT_MARKER"'), 0o755);
  writeFile(path.join(repo, 'scripts', 'git-hooks', 'commit-msg'), hookScript('printf ran > "$TRACKED_MARKER"'), 0o755);
  stage(repo, 'src/other-hooks.txt', env);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);

  const res = commit(repo, { ...env, DEFAULT_MARKER: defaultMarker, TRACKED_MARKER: trackedMarker });
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.strictEqual(fs.existsSync(defaultMarker), true);
  assert.strictEqual(fs.existsSync(trackedMarker), false);
  assert.notStrictEqual(git(repo, ['config', '--get', 'core.hooksPath'], env).status, 0);
}));

test('one install serves every worktree: each runs its own checkout runner and the shared previous hook', () => withFixture(({ repo, env, root }) => {
  mustGit(repo, ['add', '--', 'scripts'], env);
  const initialCommit = git(repo, ['commit', '-m', 'base'], env);
  assert.strictEqual(initialCommit.status, 0, `${initialCommit.stdout}\n${initialCommit.stderr}`);
  const worktree = path.join(root, 'linked-worktree');
  mustGit(repo, ['worktree', 'add', '-b', 'linked-test', worktree], env);

  const marker = path.join(root, 'worktree-hooks.txt');
  const hooksDir = hooksDirOf(worktree, env);
  assert.strictEqual(hooksDir, hooksDirOf(repo, env));
  writeFile(path.join(hooksDir, 'pre-commit'), hookScript('printf "previous\\n" >> "$HOOK_MARKER"'), 0o755);
  for (const [tree, label] of [[repo, 'main'], [worktree, 'linked']]) {
    writeFile(path.join(tree, '.githooks', 'pre-commit.d', '10-id'), hookScript(`printf "check:${label}\\n" >> "$HOOK_MARKER"`), 0o755);
    fs.chmodSync(path.join(tree, 'scripts', 'git-hooks', 'pre-commit'), 0o755);
  }
  const configBefore = localConfig(repo, env);

  const installed = install(worktree, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  assert.strictEqual(localConfig(repo, env), configBefore);

  stage(repo, 'main.txt', env);
  const mainCommit = commit(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(mainCommit.status, 0, `${mainCommit.stdout}\n${mainCommit.stderr}`);
  stage(worktree, 'linked.txt', env);
  const linkedCommit = commit(worktree, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(linkedCommit.status, 0, `${linkedCommit.stdout}\n${linkedCommit.stderr}`);
  assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'check:main\nprevious\ncheck:linked\nprevious\n');

  mustGit(repo, ['worktree', 'remove', '--force', worktree], env);
  stage(repo, 'after-removal.txt', env);
  const afterRemoval = commit(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(afterRemoval.status, 0, `${afterRemoval.stdout}\n${afterRemoval.stderr}`);
  assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'check:main\nprevious\ncheck:linked\nprevious\ncheck:main\nprevious\n');
}));

test('installer and uninstaller refuse when an unmanaged hook and a saved previous hook both exist', () => withFixture(({ repo, env }) => {
  const hooksDir = hooksDirOf(repo, env);
  writeFile(path.join(hooksDir, 'pre-commit'), hookScript('exit 0'), 0o755);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  writeFile(path.join(hooksDir, 'pre-commit'), hookScript('exit 0 # another tool replaced the shim'), 0o755);
  const before = snapshotDir(hooksDir);

  const reinstalled = install(repo, env);
  assert.notStrictEqual(reinstalled.status, 0, `${reinstalled.stdout}\n${reinstalled.stderr}`);
  assert.ok(reinstalled.stderr.includes(PREVIOUS_NAME), reinstalled.stderr);
  const removed = uninstall(repo, env);
  assert.notStrictEqual(removed.status, 0, `${removed.stdout}\n${removed.stderr}`);
  assert.deepStrictEqual(snapshotDir(hooksDir), before);
}));

test('installer refuses a stale managed shim that another tool moved aside', () => withFixture(({ repo, env }) => {
  const hooksDir = hooksDirOf(repo, env);
  const installed = install(repo, env);
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  fs.renameSync(path.join(hooksDir, 'pre-commit'), path.join(hooksDir, 'pre-commit.legacy'));
  writeFile(path.join(hooksDir, 'pre-commit'), hookScript('exec "${0%/*}/pre-commit.legacy" "$@"'), 0o755);
  const before = snapshotDir(hooksDir);

  const reinstalled = install(repo, env);
  assert.notStrictEqual(reinstalled.status, 0, `${reinstalled.stdout}\n${reinstalled.stderr}`);
  assert.ok(reinstalled.stderr.includes('pre-commit.legacy'), reinstalled.stderr);
  assert.deepStrictEqual(snapshotDir(hooksDir), before);
}));

test('installer refuses a symlinked hooks directory', () => withFixture(({ repo, env, root }) => {
  const hooksDir = hooksDirOf(repo, env);
  const sharedHooks = path.join(root, 'shared-hooks');
  fs.rmSync(hooksDir, { recursive: true, force: true });
  fs.mkdirSync(sharedHooks);
  fs.symlinkSync(sharedHooks, hooksDir, 'dir');

  const installed = install(repo, env);
  assert.notStrictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  assert.match(installed.stderr, /symbolic link|symlink/i);
  assert.deepStrictEqual(fs.readdirSync(sharedHooks), []);
}));

test('installer refuses a runner outside the working tree', () => withFixture(({ repo, env, root }) => {
  const outsideDir = path.join(root, 'outside-runner-dir');
  fs.mkdirSync(outsideDir);
  for (const file of ['pre-commit', 'install.sh']) {
    fs.copyFileSync(path.join(repo, 'scripts', 'git-hooks', file), path.join(outsideDir, file));
    fs.chmodSync(path.join(outsideDir, file), 0o755);
  }
  const hooksDir = hooksDirOf(repo, env);
  const before = snapshotDir(hooksDir);

  const installed = runInstaller(path.join(outsideDir, 'install.sh'), repo, env);
  assert.notStrictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  assert.match(installed.stderr, /working tree/i);
  assert.deepStrictEqual(snapshotDir(hooksDir), before);
}));

// --- gh ---

async function withStubGh(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-gh-stub-'));
  const bin = path.join(dir, 'bin');
  const configDir = path.join(dir, 'config');
  fs.mkdirSync(bin);
  fs.mkdirSync(configDir);
  fs.writeFileSync(path.join(configDir, 'hosts.yml'), 'ghe.invalid:\n    user: someone\n');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node
'use strict';
process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  hasGhRepo: Object.hasOwn(process.env, 'GH_REPO'),
  ghHost: process.env.GH_HOST ?? null,
  ghConfigDir: process.env.GH_CONFIG_DIR ?? null,
}));
`);
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  try {
    return await fn({ dir, bin, configDir });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('ghEnvironment deletes GH_REPO and sets GH_HOST to github.com without mutating base', () => {
  const base = { PATH: '/bin', GH_REPO: 'attacker/repo', GH_HOST: 'ghe.invalid', OTHER: '1' };
  const env = ghEnvironment(base);
  assert.strictEqual(GH_HOST, 'github.com');
  assert.strictEqual(Object.hasOwn(env, 'GH_REPO'), false);
  assert.strictEqual(env.GH_HOST, 'github.com');
  assert.strictEqual(env.OTHER, '1');
  assert.strictEqual(base.GH_REPO, 'attacker/repo');
  assert.strictEqual(base.GH_HOST, 'ghe.invalid');
});

test('ghSync passes GH_HOST=github.com and removes GH_REPO when parent sets both and hosts.yml targets another host', () => withStubGh(({ bin, configDir }) => {
  const saved = { PATH: process.env.PATH, GH_HOST: process.env.GH_HOST, GH_REPO: process.env.GH_REPO, GH_CONFIG_DIR: process.env.GH_CONFIG_DIR };
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH || ''}`;
  process.env.GH_HOST = 'ghe.invalid';
  process.env.GH_REPO = 'attacker/evil';
  process.env.GH_CONFIG_DIR = configDir;
  try {
    const result = ghSync(['pr', 'view', '1'], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    const seen = JSON.parse(result.stdout);
    assert.deepStrictEqual(seen.argv, ['pr', 'view', '1']);
    assert.strictEqual(seen.hasGhRepo, false);
    assert.strictEqual(seen.ghHost, 'github.com');
    assert.strictEqual(seen.ghConfigDir, configDir);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}));

test('ghAsync passes GH_HOST=github.com and removes GH_REPO', async () => withStubGh(async ({ bin, configDir }) => {
  const saved = { PATH: process.env.PATH, GH_HOST: process.env.GH_HOST, GH_REPO: process.env.GH_REPO, GH_CONFIG_DIR: process.env.GH_CONFIG_DIR };
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH || ''}`;
  process.env.GH_HOST = 'ghe.invalid';
  process.env.GH_REPO = 'attacker/evil';
  process.env.GH_CONFIG_DIR = configDir;
  try {
    const seen = await new Promise((resolve, reject) => {
      const child = ghAsync(['run', 'watch', '99'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code !== 0) reject(new Error(`unexpected exit ${code}`));
        else resolve(JSON.parse(out));
      });
    });
    assert.deepStrictEqual(seen.argv, ['run', 'watch', '99']);
    assert.strictEqual(seen.hasGhRepo, false);
    assert.strictEqual(seen.ghHost, 'github.com');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}));

test('ghSync reports ENOENT when gh is absent from PATH', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-gh-missing-'));
  try {
    const result = ghSync(['--version'], { encoding: 'utf8', env: { PATH: empty } });
    assert.ok(result.error, 'expected spawn error when gh is absent');
    assert.strictEqual(result.error.code, 'ENOENT');
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

// Records each requested endpoint and answers page N with pages[N - 1].
function pageReader(pages) {
  const seen = [];
  return { seen, json: (endpoint) => { seen.push(endpoint); return pages[seen.length - 1]; } };
}

const pageFailure = (kind) => new Error(`page failure: ${kind}`);
const fullPage = () => Array.from({ length: 100 }, (_, index) => index);

test('restPages joins array pages with the ? separator and stops on a short page', () => {
  const { seen, json } = pageReader([fullPage(), ['last']]);
  assert.deepStrictEqual(restPages(json, 'repos/o/r/rules', undefined, pageFailure), [...fullPage(), 'last']);
  assert.deepStrictEqual(seen, ['repos/o/r/rules?per_page=100&page=1', 'repos/o/r/rules?per_page=100&page=2']);
});

test('restPages reads a collection with the & separator and stops when total_count is reached', () => {
  const { seen, json } = pageReader([{ total_count: 3, jobs: [1, 2] }, { total_count: 3, jobs: [3] }]);
  assert.deepStrictEqual(restPages(json, 'runs?filter=latest', 'jobs', pageFailure), [1, 2, 3]);
  assert.deepStrictEqual(seen, ['runs?filter=latest&per_page=100&page=1', 'runs?filter=latest&per_page=100&page=2']);
});

test('restPages fails as incomplete on an empty page before total_count', () => {
  const { json } = pageReader([{ total_count: 2, jobs: [1] }, { total_count: 2, jobs: [] }]);
  assert.throws(() => restPages(json, 'runs', 'jobs', pageFailure), /^Error: page failure: incomplete$/);
});

test('restPages fails as invalid on a page that is not an array', () => {
  for (const [page, collection] of [[{ message: 'no' }, undefined], [{ total_count: 0 }, 'jobs'], [null, 'jobs']]) {
    const { json } = pageReader([page]);
    assert.throws(() => restPages(json, 'runs', collection, pageFailure), /^Error: page failure: invalid$/);
  }
});

test('restPages fails as limit after exactly 1000 full pages without total_count', () => {
  let reads = 0;
  const json = () => { reads += 1; return fullPage(); };
  assert.throws(() => restPages(json, 'runs', undefined, pageFailure), /^Error: page failure: limit$/);
  assert.strictEqual(reads, 1000);
});

test('restPages passes an exception from json through unchanged', () => {
  const original = new TypeError('reader failed');
  assert.throws(() => restPages(() => { throw original; }, 'runs', undefined, pageFailure), (error) => error === original);
});

run('git-hooks-chain');
