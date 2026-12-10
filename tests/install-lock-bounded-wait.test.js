'use strict';

// #1864: the project install lock waits a bounded time for a live owner
// (DHPK_INSTALL_LOCK_WAIT_SECONDS, default 30) and is never stolen.
// The installer runs in-process and blocks the event loop while it waits, so
// every lock holder here is a separate process.

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { fakePlugin, write } = require('./_lib/shared-projection-plugin');
const { LOCK, tempDir, cleanup, makeRunIn } = require('./_lib/adapter-journal-sweep');

const WAIT_ENV = 'DHPK_INSTALL_LOCK_WAIT_SECONDS';
const HOLD_MS = 700;

// A live process that owns the lock file and removes it after `holdMs`.
function startHolder(project, host, holdMs) {
  const lockFile = path.join(project, LOCK);
  const child = spawn(process.execPath, ['-e',
    'const fs = require("node:fs");' +
    `setTimeout(() => { fs.rmSync(${JSON.stringify(lockFile)}, { force: true }); process.exit(0); }, ${holdMs});`,
  ], { stdio: 'ignore' });
  fs.mkdirSync(path.join(project, '.agents'), { recursive: true });
  write(lockFile, `${JSON.stringify({ pid: child.pid, host, start: '2026-11-10T00:00:00.000Z' })}\n`);
  return child;
}

// A live process that owns the lock file until the test writes to its stdin
// (or `maxMs` passes, so a broken test cannot hang).
function startSignalHolder(project, host, maxMs) {
  const lockFile = path.join(project, LOCK);
  const child = spawn(process.execPath, ['-e',
    'const fs = require("node:fs");' +
    `const release = () => { fs.rmSync(${JSON.stringify(lockFile)}, { force: true }); process.exit(0); };` +
    `process.stdin.once("data", release); setTimeout(release, ${maxMs});`,
  ], { stdio: ['pipe', 'ignore', 'ignore'] });
  fs.mkdirSync(path.join(project, '.agents'), { recursive: true });
  write(lockFile, `${JSON.stringify({ pid: child.pid, host, start: '2026-11-10T00:00:00.000Z' })}\n`);
  return child;
}

function withWait(seconds, action) {
  const previous = process.env[WAIT_ENV];
  if (seconds === null) delete process.env[WAIT_ENV];
  else process.env[WAIT_ENV] = String(seconds);
  try {
    return action();
  } finally {
    if (previous === undefined) delete process.env[WAIT_ENV];
    else process.env[WAIT_ENV] = previous;
  }
}

test('testInstallLock_waitSettingUnset_waitsForLiveOwnerByDefault', () => {
  const plugin = fakePlugin();
  const project = tempDir('dhpk-lock-wait-default-');
  const holder = startHolder(project, 'cursor', 1000);
  try {
    fs.mkdirSync(path.join(project, '.git'));
    const started = Date.now();
    const outcome = withWait(null, () => makeRunIn('codex')(plugin, project));
    assert.strictEqual(outcome.code, 0, `${outcome.stdout}\n${outcome.stderr}`);
    assert.ok(Date.now() - started >= 900, 'the installer must have waited for the owner');
    assert.strictEqual(fs.existsSync(path.join(project, LOCK)), false);
    assert.ok(fs.existsSync(path.join(project, '.codex')));
  } finally {
    holder.kill();
    cleanup(plugin, project);
  }
});

test('testInstallLock_liveOwnerReleasesWithinBudget_secondInstallerSucceeds', () => {
  const plugin = fakePlugin();
  const project = tempDir('dhpk-lock-wait-ok-');
  const holder = startHolder(project, 'cursor', HOLD_MS);
  try {
    fs.mkdirSync(path.join(project, '.git'));
    const started = Date.now();
    const outcome = withWait(30, () => makeRunIn('codex')(plugin, project));
    assert.strictEqual(outcome.code, 0, `${outcome.stdout}\n${outcome.stderr}`);
    assert.ok(Date.now() - started >= HOLD_MS - 100, 'the installer must have waited for the owner');
    assert.strictEqual(fs.existsSync(path.join(project, LOCK)), false);
    assert.ok(fs.existsSync(path.join(project, '.codex')));
  } finally {
    holder.kill();
    cleanup(plugin, project);
  }
});

test('testInstallLock_liveOwnerHoldsPastBudget_blockedNamingPidSettingAndRerun', () => {
  const plugin = fakePlugin();
  const project = tempDir('dhpk-lock-wait-late-');
  const holder = startHolder(project, 'cursor', 60000);
  try {
    fs.mkdirSync(path.join(project, '.git'));
    const started = Date.now();
    const outcome = withWait(0.3, () => makeRunIn('codex')(plugin, project));
    assert.strictEqual(outcome.code, 2, `${outcome.stdout}\n${outcome.stderr}`);
    assert.strictEqual(outcome.verdict, 'BLOCKED', `${outcome.stdout}\n${outcome.stderr}`);
    assert.ok(Date.now() - started >= 250, 'the installer must have waited out the budget');
    assert.match(outcome.stderr, new RegExp(`already reconciling this project: \\.agents/\\.dhpk-install\\.lock \\(held by the cursor installer, pid ${holder.pid}`));
    assert.match(outcome.stderr, new RegExp(`wait for pid ${holder.pid} to finish and re-run`));
    assert.ok(outcome.stderr.includes(WAIT_ENV), outcome.stderr);
    assert.ok(fs.existsSync(path.join(project, LOCK)), 'a live lock is never stolen');
    assert.strictEqual(fs.existsSync(path.join(project, '.codex')), false);
  } finally {
    holder.kill();
    cleanup(plugin, project);
  }
});

test('testInstallLock_invalidWaitSetting_isRefusedNotIgnored', () => {
  const plugin = fakePlugin();
  const project = tempDir('dhpk-lock-wait-bad-');
  const holder = startHolder(project, 'cursor', 60000);
  try {
    fs.mkdirSync(path.join(project, '.git'));
    const outcome = withWait('soon', () => makeRunIn('codex')(plugin, project));
    assert.strictEqual(outcome.code, 2, `${outcome.stdout}\n${outcome.stderr}`);
    assert.ok(outcome.stderr.includes(`${WAIT_ENV} must be a non-negative number of seconds`), outcome.stderr);
  } finally {
    holder.kill();
    cleanup(plugin, project);
  }
});

// An invalid or unbounded setting is refused even when nobody holds the lock.
for (const value of ['soon', '-1', 'NaN', '3601', '1e300', '1e308']) {
  test(`testInstallLock_invalidWaitSetting_${value}_isRefusedOnAnUncontendedProject`, () => {
    const plugin = fakePlugin();
    const project = tempDir('dhpk-lock-wait-uncontended-');
    try {
      fs.mkdirSync(path.join(project, '.git'));
      const outcome = withWait(value, () => makeRunIn('codex')(plugin, project));
      assert.strictEqual(outcome.code, 2, `${outcome.stdout}\n${outcome.stderr}`);
      assert.ok(outcome.stderr.includes(`${WAIT_ENV} must be a non-negative number of seconds, at most 3600`), outcome.stderr);
      assert.strictEqual(fs.existsSync(path.join(project, '.codex')), false);
      assert.strictEqual(fs.existsSync(path.join(project, '.agents')), false);
    } finally {
      cleanup(plugin, project);
    }
  });
}

// Child mode: one installer run as a separate process.
if (process.argv[2] === '--child') {
  const [, , , host, pluginRoot, projectRoot] = process.argv;
  fs.writeSync(1, 'started\n');
  const outcome = makeRunIn(host)(pluginRoot, projectRoot);
  fs.writeSync(1, `${JSON.stringify({ code: outcome.code, stderr: outcome.stderr })}\n`);
  process.exit(0);
}

// One installer child: `started` resolves when it is about to run, `done` with
// its report; `exited()` tells whether it has already finished.
function runChild(host, plugin, project) {
  let exited = false;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const done = new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename, '--child', host, plugin, project],
      { env: { ...process.env, [WAIT_ENV]: '60' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.includes('started\n')) markStarted();
    });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (status) => {
      exited = true;
      const report = out.split('\n').filter(Boolean).pop();
      if (!report || report === 'started') reject(new Error(`${host} child produced no report (exit ${status}): ${err}`));
      else resolve(JSON.parse(report));
    });
  });
  return { started, done, exited: () => exited };
}

test('testInstallLock_overlappingCodexAndCursorUpdates_bothFinish', async () => {
  const plugin = fakePlugin();
  const project = tempDir('dhpk-lock-wait-overlap-');
  // A live holder owns the lock until the test releases it, which happens only
  // after both children have started and had time to reach the lock. A child
  // cannot finish while the lock is held, so a child that is still running at
  // the release has provably waited; the 30 s holder bound only stops a hang.
  const holder = startSignalHolder(project, 'codex', 30000);
  try {
    fs.mkdirSync(path.join(project, '.git'));
    const codexRun = runChild('codex', plugin, project);
    const cursorRun = runChild('cursor', plugin, project);
    await Promise.all([codexRun.started, cursorRun.started]);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.strictEqual(codexRun.exited() || cursorRun.exited(), false, 'both runs must still be waiting on the live holder');
    assert.ok(fs.existsSync(path.join(project, LOCK)), 'the holder lock must still be in place');
    holder.stdin.write('release\n');
    const [codex, cursor] = await Promise.all([codexRun.done, cursorRun.done]);
    assert.strictEqual(codex.code, 0, codex.stderr);
    assert.strictEqual(cursor.code, 0, cursor.stderr);
    assert.ok(fs.existsSync(path.join(project, '.codex')));
    assert.ok(fs.existsSync(path.join(project, '.cursor')));
    assert.strictEqual(fs.existsSync(path.join(project, LOCK)), false);
  } finally {
    holder.kill();
    cleanup(plugin, project);
  }
});

// The second refusal site: a dead owner's lock is being removed (--recover)
// when a live installer swaps in a fresh lock; that lock is restored, never
// removed, and the refusal carries the same pid and retry hint.
test('testInstallLock_freshLockSwappedInDuringRemoval_blockedNamingPidAndRerun', () => {
  const plugin = fakePlugin();
  const project = tempDir('dhpk-lock-wait-swap-');
  const holder = startHolder(project, 'cursor', 60000);
  const lockFile = path.join(project, LOCK);
  const fresh = fs.readFileSync(lockFile, 'utf8');
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const realRename = fs.renameSync;
  let swapped = false;
  try {
    fs.mkdirSync(path.join(project, '.git'));
    write(lockFile, `${JSON.stringify({ pid: dead, host: 'codex', start: '2026-11-10T00:00:00.000Z' })}\n`);
    fs.renameSync = (from, to) => {
      if (!swapped && from === lockFile) {
        swapped = true;
        fs.writeFileSync(lockFile, fresh);
      }
      return realRename.call(fs, from, to);
    };
    const outcome = withWait(0, () => makeRunIn('codex')(plugin, project, { recover: true }));
    assert.strictEqual(swapped, true, 'the lock removal must have been reached');
    assert.strictEqual(outcome.code, 2, `${outcome.stdout}\n${outcome.stderr}`);
    assert.strictEqual(outcome.verdict, 'BLOCKED', `${outcome.stdout}\n${outcome.stderr}`);
    assert.match(outcome.stderr, new RegExp(`pid ${holder.pid}`));
    assert.match(outcome.stderr, new RegExp(`wait for pid ${holder.pid} to finish and re-run`));
    assert.strictEqual(fs.readFileSync(lockFile, 'utf8'), fresh, 'the live lock must be restored');
  } finally {
    fs.renameSync = realRename;
    holder.kill();
    cleanup(plugin, project);
  }
});

run('install-lock-bounded-wait');
