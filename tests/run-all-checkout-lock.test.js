'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');
const { hasContent } = require('./_lib/poll-until');

const REPO = path.join(__dirname, '..');
const LOCK_NAME = 'dhpk-test-run-all.lock';
const FIXTURES = [];
const HOLD_TEST = `
'use strict';
const fs = require('node:fs');
const { test, run, assert } = require('./_lib/tinytest');
test('fixture test waits only when requested', async () => {
  if (process.env.DHPK_LOCK_STARTED_FILE) fs.writeFileSync(process.env.DHPK_LOCK_STARTED_FILE, 'started');
  if (process.env.DHPK_LOCK_HOLD === '1') {
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (!fs.existsSync(process.env.DHPK_LOCK_RELEASE_FILE)) return;
        clearInterval(timer);
        resolve();
      }, 10);
    });
  }
  assert.ok(true);
});
run('fixture-hold');
`;
const FAIL_TEST = `
'use strict';
const { test, run, assert } = require('./_lib/tinytest');
test('fixture can fail on demand', () => {
  if (process.env.DHPK_LOCK_FAIL === '1') assert.fail('requested fixture failure');
  assert.ok(true);
});
run('fixture-failure');
`;

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function makeFixture({ initializeGit = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-run-all-lock-'));
  FIXTURES.push(root);
  fs.mkdirSync(path.join(root, 'tests', '_lib'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'tests', 'run-all.js'), path.join(root, 'tests', 'run-all.js'));
  fs.copyFileSync(path.join(REPO, 'tests', '_lib', 'tinytest.js'), path.join(root, 'tests', '_lib', 'tinytest.js'));
  for (const file of ['assertion-evidence.js', 'bounded-child-process.js', 'terminate-process-group.js', 'test-run-lock.js', 'test-schedule.js', 'host-executable.js', 'bounded-filesystem.js']) {
    const source = path.join(REPO, 'scripts', 'lib', file);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(root, 'scripts', 'lib', file));
  }
  fs.writeFileSync(path.join(root, 'tests', 'a-hold.test.js'), HOLD_TEST);
  fs.writeFileSync(path.join(root, 'tests', 'z-failure.test.js'), FAIL_TEST);

  if (initializeGit) {
    git(root, ['init', '-q']);
    git(root, ['config', 'user.name', 'Fixture']);
    git(root, ['config', 'user.email', 'fixture@example.invalid']);
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'fixture']);
  }
  return root;
}

function runner(root, args = [], env = {}) {
  const child = spawn(process.execPath, [path.join(root, 'tests', 'run-all.js'), ...args], {
    cwd: root,
    env: { ...process.env, DHPK_TEST_JOBS: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const closed = new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, closed };
}

function lockPath(root) {
  return path.join(git(root, ['rev-parse', '--absolute-git-dir']), LOCK_NAME);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(file, processHandle, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hasContent(file)) return;
    if (processHandle.child.exitCode !== null || processHandle.child.signalCode !== null) {
      const result = await processHandle.closed;
      throw new Error(`runner exited before creating ${path.basename(file)}: ${result.stderr || result.stdout}`);
    }
    await delay(10);
  }
  throw new Error(`timed out waiting for ${file}`);
}

async function waitForExit(processHandle, timeoutMs = 15000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('runner did not exit in time')), timeoutMs);
  });
  try {
    return await Promise.race([processHandle.closed, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function killRunner(processHandle) {
  if (processHandle.child.exitCode !== null || processHandle.child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') processHandle.child.kill('SIGKILL');
    else process.kill(-processHandle.child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function releaseFixture(releaseFile) {
  fs.writeFileSync(releaseFile, 'release');
}

test('a full run rejects a second full run while subsets and direct files remain runnable', async () => {
  const root = makeFixture();
  const started = path.join(root, '.git', 'started');
  const release = path.join(root, '.git', 'release');
  const secondStarted = path.join(root, '.git', 'second-started');
  const first = runner(root, [], {
    DHPK_LOCK_HOLD: '1',
    DHPK_LOCK_STARTED_FILE: started,
    DHPK_LOCK_RELEASE_FILE: release,
  });
  try {
    await waitForFile(started, first);
    assert.ok(fs.existsSync(lockPath(root)), 'the active full run owns a checkout lock');

    const second = runner(root, [], { DHPK_LOCK_STARTED_FILE: secondStarted });
    const rejected = await waitForExit(second);
    assert.strictEqual(rejected.code, 2);
    assert.match(rejected.stderr, new RegExp(`pid ${first.child.pid}`));
    assert.match(rejected.stderr, /started at \d{4}-\d{2}-\d{2}T/);
    assert.strictEqual(fs.existsSync(secondStarted), false, 'the rejected run starts no tests');

    const subset = runner(root, ['tests/a-hold.test.js']);
    assert.strictEqual((await waitForExit(subset)).code, 0);
    const direct = spawnSync(process.execPath, [path.join(root, 'tests', 'a-hold.test.js')], {
      cwd: root,
      env: { ...process.env, DHPK_TEST_JOBS: '1' },
      encoding: 'utf8',
      timeout: ANSWER_LIMIT_MS,
    });
    assert.strictEqual(direct.status, 0, direct.stderr);

    const statusBefore = git(root, ['status', '--short']);
    assert.strictEqual(statusBefore, '');
  } finally {
    releaseFixture(release);
  }
  assert.strictEqual((await waitForExit(first)).code, 0);
  assert.strictEqual(fs.existsSync(lockPath(root)), false, 'normal completion releases the lock');
});

test('a full run without a git directory removes its fallback lock from TMPDIR', async () => {
  const root = makeFixture({ initializeGit: false });
  const isolatedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-run-all-test-tmp-'));
  FIXTURES.push(isolatedTmpDir);

  const result = await waitForExit(runner(root, [], { TMPDIR: isolatedTmpDir }));
  assert.strictEqual(result.code, 0, result.stderr);
  assert.deepStrictEqual(
    fs.readdirSync(isolatedTmpDir).filter((entry) => entry.startsWith('dhpk-run-all-')),
    [],
    'normal completion removes the fallback lock from the isolated TMPDIR'
  );
});

test('stale locks are cleared and separate worktrees can run independently', async () => {
  const root = makeFixture();
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
  fs.writeFileSync(lockPath(root), `${JSON.stringify({ pid: dead, startTime: '2000-01-01T00:00:00.000Z' })}\n`);
  const staleRun = runner(root);
  assert.strictEqual((await waitForExit(staleRun)).code, 0);
  assert.strictEqual(fs.existsSync(lockPath(root)), false, 'the stale lock was replaced and released');

  const secondRoot = `${root}-worktree`;
  FIXTURES.push(secondRoot);
  git(root, ['worktree', 'add', '--detach', secondRoot, 'HEAD']);
  const firstStarted = path.join(root, '.git', 'worktree-one-started');
  const firstRelease = path.join(root, '.git', 'worktree-one-release');
  const secondGitDir = git(secondRoot, ['rev-parse', '--absolute-git-dir']);
  const secondStarted = path.join(secondGitDir, 'worktree-two-started');
  const secondRelease = path.join(secondGitDir, 'worktree-two-release');
  const first = runner(root, [], {
    DHPK_LOCK_HOLD: '1',
    DHPK_LOCK_STARTED_FILE: firstStarted,
    DHPK_LOCK_RELEASE_FILE: firstRelease,
  });
  const second = runner(secondRoot, [], {
    DHPK_LOCK_HOLD: '1',
    DHPK_LOCK_STARTED_FILE: secondStarted,
    DHPK_LOCK_RELEASE_FILE: secondRelease,
  });
  try {
    await Promise.all([waitForFile(firstStarted, first), waitForFile(secondStarted, second)]);
    assert.ok(fs.existsSync(lockPath(root)));
    assert.ok(fs.existsSync(lockPath(secondRoot)));
  } finally {
    releaseFixture(firstRelease);
    releaseFixture(secondRelease);
  }
  assert.strictEqual((await waitForExit(first)).code, 0);
  assert.strictEqual((await waitForExit(second)).code, 0);
});

test('failure and signal exits release the full-run lock', async () => {
  const root = makeFixture();
  const failed = runner(root, [], { DHPK_LOCK_FAIL: '1' });
  const failedResult = await waitForExit(failed);
  assert.strictEqual(failedResult.code, 1);
  assert.strictEqual(fs.existsSync(lockPath(root)), false, 'failure exit releases the lock');

  const started = path.join(root, '.git', 'signal-started');
  const release = path.join(root, '.git', 'signal-release');
  const signaled = runner(root, [], {
    DHPK_TEST_JOBS: '2',
    DHPK_LOCK_HOLD: '1',
    DHPK_LOCK_STARTED_FILE: started,
    DHPK_LOCK_RELEASE_FILE: release,
  });
  try {
    await waitForFile(started, signaled);
    assert.ok(fs.existsSync(lockPath(root)), 'the signal test starts with an owned lock');
    signaled.child.kill('SIGTERM');
    fs.writeFileSync(release, 'release');
    const result = await waitForExit(signaled);
    assert.ok(result.code !== 0 || result.signal, `the signal terminates the full run: ${JSON.stringify(result)}`);
    assert.strictEqual(fs.existsSync(lockPath(root)), false, 'signal exit releases the lock');
  } finally {
    releaseFixture(release);
    killRunner(signaled);
  }
});

process.on('exit', () => {
  for (const root of FIXTURES) fs.rmSync(root, { recursive: true, force: true });
});

run('run-all-checkout-lock');
