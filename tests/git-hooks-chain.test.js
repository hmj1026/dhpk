'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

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

test('installer rejects a configured hooksPath containing a newline', () => withFixture(({ repo, env }) => {
  const hooksDir = `${path.join(repo, 'prior-hooks')}\n`;
  fs.mkdirSync(hooksDir);
  mustGit(repo, ['config', '--local', 'core.hooksPath', hooksDir], env);

  const installed = install(repo, env);
  assert.notStrictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  assert.match(installed.stderr, /core\.hooksPath.*newline|newline.*core\.hooksPath/i);
  assert.strictEqual(git(repo, ['config', '--local', '--get', 'core.hooksPath'], env).stdout, `${hooksDir}\n`);
}));

test('installer does not chain the runner through path aliases of its directory', () => {
  const outcomes = [];
  for (const aliasKind of ['trailing slash', 'symlink']) {
    withFixture(({ repo, env }) => {
      const runnerDir = path.join(repo, 'scripts', 'git-hooks');
      let hooksPath = `${runnerDir}${path.sep}`;
      if (aliasKind === 'symlink') {
        hooksPath = path.join(repo, '.runner-alias');
        fs.symlinkSync(runnerDir, hooksPath, 'dir');
      }
      mustGit(repo, ['config', '--local', 'core.hooksPath', hooksPath], env);

      const installed = install(repo, env);
      assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
      const chained = git(repo, ['config', '--local', '--get', 'agentsafety.chainedPreCommit'], env);
      outcomes.push(`${aliasKind}: ${chained.status === 0 ? chained.stdout.trim() : 'no chain'}`);
    }, `repo-${aliasKind.replaceAll(' ', '-')}`);
  }
  assert.deepStrictEqual(outcomes, ['trailing slash: no chain', 'symlink: no chain']);
});

test('installer preserves a script directory ending in a newline', () => withFixture(({ repo, env }) => {
  const hooksDir = path.join(repo, 'scripts', 'git-hooks');
  const newlineHooksDir = `${hooksDir}\n`;
  fs.renameSync(hooksDir, newlineHooksDir);
  stage(repo, 'src/script-path.txt', env);

  const installerPath = path.join(newlineHooksDir, 'install.sh');
  const installed = spawnSync('sh', [installerPath, 'install'], {
    cwd: repo,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  const configuredHooksPath = git(repo, ['config', '--local', '--get', 'core.hooksPath'], env);
  assert.strictEqual(configuredHooksPath.status, 0, configuredHooksPath.stderr);
  assert.strictEqual(configuredHooksPath.stdout, `${newlineHooksDir}\n`);

  const res = commit(repo, env);
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
}));

test('an existing default hook is chained, and its failure rejects commit while preserving args and stdin', () => withFixture(({ repo, env, root }) => {
  const marker = path.join(root, 'old-hook.txt');
  const hookPath = path.resolve(repo, mustGit(repo, ['rev-parse', '--git-path', 'hooks'], env), 'pre-commit');
  writeFile(hookPath, hookScript(
    `printf '%s\\n' "$#" "$1" "$2" > "$HOOK_MARKER.args"\nIFS= read -r line || line=EOF\nprintf '%s\\n' "$line" > "$HOOK_MARKER.stdin"\nprintf 'old hook rejected commit\\n' >&2\nexit 23`,
  ), 0o755);
  stage(repo, 'src/blocked.txt', env);
  const installed = install(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  assert.ok(installed.stdout.includes(hookPath), installed.stdout);

  const commitResult = commit(repo, { ...env, HOOK_MARKER: marker });
  assert.notStrictEqual(commitResult.status, 0, `${commitResult.stdout}\n${commitResult.stderr}`);
  assert.ok(fs.readFileSync(marker + '.args', 'utf8').startsWith('0\n'));
  assert.ok(`${commitResult.stdout}\n${commitResult.stderr}`.includes('old hook rejected commit'));

  const runner = path.join(repo, 'scripts', 'git-hooks', 'pre-commit');
  const direct = spawnSync('/bin/sh', [runner, 'arg one', 'second'], {
    cwd: repo,
    input: 'forwarded input\n',
    encoding: 'utf8',
    env: { ...process.env, ...env, HOOK_MARKER: marker },
  });
  assert.strictEqual(direct.status, 23, `${direct.stdout}\n${direct.stderr}`);
  assert.strictEqual(fs.readFileSync(marker + '.args', 'utf8'), '2\narg one\nsecond\n');
  assert.strictEqual(fs.readFileSync(marker + '.stdin', 'utf8'), 'forwarded input\n');
}));

test('a previous local core.hooksPath hook is chained and install is idempotent', () => withFixture(({ repo, env, root }) => {
  const marker = path.join(root, 'husky-hook.txt');
  const huskyDir = path.join(repo, '.husky');
  writeFile(path.join(huskyDir, 'pre-commit'), hookScript('printf "husky\\n" >> "$HOOK_MARKER"'), 0o755);
  mustGit(repo, ['config', '--local', 'core.hooksPath', '.husky'], env);
  stage(repo, 'src/husky.txt', env);

  const first = install(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(first.status, 0, `${first.stdout}\n${first.stderr}`);
  const chained = mustGit(repo, ['config', '--local', '--get', 'agentsafety.chainedPreCommit'], env);
  assert.strictEqual(chained, path.join(huskyDir, 'pre-commit'));
  const configBeforeSecondInstall = git(repo, ['config', '--local', '--list', '--null'], env).stdout;
  const second = install(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(second.status, 0, `${second.stdout}\n${second.stderr}`);
  assert.strictEqual(git(repo, ['config', '--local', '--list', '--null'], env).stdout, configBeforeSecondInstall);

  const res = commit(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'husky\n');
}));

test('uninstall restores a previous local hooksPath and removes installer config', () => withFixture(({ repo, env, root }) => {
  const marker = path.join(root, 'restored-hook.txt');
  writeFile(path.join(repo, '.husky', 'pre-commit'), hookScript('printf "restored\\n" >> "$HOOK_MARKER"'), 0o755);
  mustGit(repo, ['config', '--local', 'core.hooksPath', '.husky'], env);
  stage(repo, 'src/uninstall.txt', env);
  const installed = install(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);

  const removed = uninstall(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(removed.status, 0, `${removed.stdout}\n${removed.stderr}`);
  assert.strictEqual(mustGit(repo, ['config', '--local', '--get', 'core.hooksPath'], env), '.husky');
  assert.notStrictEqual(git(repo, ['config', '--local', '--get', 'agentsafety.chainedPreCommit'], env).status, 0);
  const res = commit(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'restored\n');
}));

test('a global hooksPath is chained and uninstall reveals the original global setting', () => withFixture(({ repo, env, root }) => {
  const marker = path.join(root, 'global-hook.txt');
  const globalHooks = path.join(root, 'global-hooks');
  writeFile(path.join(globalHooks, 'pre-commit'), hookScript('printf "global\\n" >> "$HOOK_MARKER"'), 0o755);
  mustGit(repo, ['config', '--global', 'core.hooksPath', globalHooks], env);
  stage(repo, 'src/global-hook.txt', env);
  const installed = install(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  assert.strictEqual(mustGit(repo, ['config', '--local', '--get', 'agentsafety.chainedPreCommit'], env), path.join(globalHooks, 'pre-commit'));

  const res = commit(repo, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'global\n');

  const removed = uninstall(repo, env);
  assert.strictEqual(removed.status, 0, `${removed.stdout}\n${removed.stderr}`);
  assert.notStrictEqual(git(repo, ['config', '--local', '--get', 'core.hooksPath'], env).status, 0);
  assert.strictEqual(mustGit(repo, ['config', '--get', 'core.hooksPath'], env), globalHooks);
}));

test('installer chains an existing hook in a linked worktree git hooks directory', () => withFixture(({ repo, env, root }) => {
  writeFile(path.join(repo, 'README.md'), 'base\n');
  mustGit(repo, ['add', 'README.md'], env);
  const initialCommit = git(repo, ['commit', '-m', 'base'], env);
  assert.strictEqual(initialCommit.status, 0, `${initialCommit.stdout}\n${initialCommit.stderr}`);

  const worktree = path.join(root, 'linked-worktree');
  mustGit(repo, ['worktree', 'add', '-b', 'linked-test', worktree], env);
  const marker = path.join(root, 'linked-hook.txt');
  const hooksDir = mustGit(worktree, ['rev-parse', '--git-path', 'hooks'], env);
  const hookPath = path.resolve(worktree, hooksDir, 'pre-commit');
  writeFile(hookPath, hookScript('printf "linked\\n" >> "$HOOK_MARKER"'), 0o755);
  const runnerSource = path.join(repo, 'scripts', 'git-hooks');
  fs.mkdirSync(path.join(worktree, 'scripts', 'git-hooks'), { recursive: true });
  for (const file of ['pre-commit', 'install.sh']) {
    if (!fs.existsSync(path.join(runnerSource, file))) continue;
    fs.copyFileSync(path.join(runnerSource, file), path.join(worktree, 'scripts', 'git-hooks', file));
    fs.chmodSync(path.join(worktree, 'scripts', 'git-hooks', file), 0o755);
  }
  stage(worktree, 'linked.txt', env);

  const installed = install(worktree, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  assert.ok(installed.stdout.includes(hookPath), installed.stdout);
  const res = commit(worktree, { ...env, HOOK_MARKER: marker });
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'linked\n');
}));

run('git-hooks-chain');
