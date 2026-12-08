'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LOCK_FILENAME = 'dhpk-test-run-all.lock';

function realPathOrResolved(directory) {
  try {
    return fs.realpathSync(directory);
  } catch (_error) {
    return path.resolve(directory);
  }
}

function gitDirectory(root) {
  const gitEntry = path.join(root, '.git');
  try {
    const entryStat = fs.lstatSync(gitEntry);
    if (entryStat.isDirectory()) return realPathOrResolved(gitEntry);
    if (!entryStat.isFile()) return null;

    const contents = fs.readFileSync(gitEntry, 'utf8');
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(contents);
    if (!match) return null;
    const target = path.resolve(root, match[1]);
    if (!fs.statSync(target).isDirectory()) return null;
    return realPathOrResolved(target);
  } catch (_error) {
    return null;
  }
}

function lockPathForCheckout(checkoutRoot) {
  const root = realPathOrResolved(checkoutRoot);
  const gitDir = gitDirectory(root);
  if (gitDir) return path.join(gitDir, LOCK_FILENAME);

  // Synthetic runner fixtures may not have a .git directory. Keep their lock
  // outside the fixture so testing the runner never dirties the fixture tree.
  const key = crypto.createHash('sha256').update(root).digest('hex');
  return path.join(os.tmpdir(), `dhpk-run-all-${key}.lock`);
}

function validOwner(owner) {
  return owner
    && Number.isSafeInteger(owner.pid)
    && owner.pid > 0
    && typeof owner.startTime === 'string'
    && owner.startTime.length > 0;
}

function readOwner(lockPath) {
  try {
    const stat = fs.statSync(lockPath);
    const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    return { owner, stat, raw: JSON.stringify(owner) };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return { error };
  }
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function sameLock(left, right) {
  return Boolean(left && right
    && left.stat.dev === right.stat.dev
    && left.stat.ino === right.stat.ino
    && left.raw === right.raw);
}

function heldError(lockPath, owner) {
  if (!owner || !validOwner(owner)) {
    return new Error(`A full test run lock exists at ${lockPath}, but its owner metadata is invalid.`);
  }
  return new Error(
    `A full test run already holds this checkout lock at ${lockPath} (pid ${owner.pid}, started at ${owner.startTime}).`
  );
}

function removeStaleLock(lockPath, observed) {
  const current = readOwner(lockPath);
  if (!sameLock(observed, current)) return false;
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function writeTemporaryLock(lockPath, owner) {
  const temporaryPath = `${lockPath}.${owner.token}.tmp`;
  let descriptor = null;
  try {
    descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(owner)}\n`);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;
    fs.linkSync(temporaryPath, lockPath);
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
    try { fs.unlinkSync(temporaryPath); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

function acquireTestRunLock(checkoutRoot, { now = () => new Date() } = {}) {
  const lockPath = lockPathForCheckout(checkoutRoot);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const owner = {
    pid: process.pid,
    startTime: now().toISOString(),
    token: crypto.randomUUID(),
  };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      writeTemporaryLock(lockPath, owner);
      return () => {
        const current = readOwner(lockPath);
        if (!current || current.error || !validOwner(current.owner) || current.owner.token !== owner.token) return;
        try { fs.unlinkSync(lockPath); } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }

    const existing = readOwner(lockPath);
    if (!existing) continue;
    if (existing.error || !validOwner(existing.owner)) throw heldError(lockPath, null);
    if (processExists(existing.owner.pid)) throw heldError(lockPath, existing.owner);
    if (!removeStaleLock(lockPath, existing)) continue;
  }

  const existing = readOwner(lockPath);
  throw heldError(lockPath, existing && !existing.error ? existing.owner : null);
}

const SIGNAL_EXIT_CODES = Object.freeze({
  SIGINT: 130,
  SIGTERM: 143,
  SIGHUP: 129,
});

function registerLockCleanup(releaseLock) {
  let released = false;
  const cleanup = () => {
    if (released) return;
    released = true;
    try {
      releaseLock();
    } catch (error) {
      console.error(`Unable to release the full test run lock: ${error.message}`);
    }
  };
  const onExit = () => cleanup();
  process.once('exit', onExit);

  const signalHandlers = new Map();
  for (const [signal, exitCode] of Object.entries(SIGNAL_EXIT_CODES)) {
    const handler = () => {
      cleanup();
      process.exit(exitCode);
    };
    signalHandlers.set(signal, handler);
    process.once(signal, handler);
  }

  return () => {
    cleanup();
    process.removeListener('exit', onExit);
    for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
  };
}

module.exports = {
  LOCK_FILENAME,
  lockPathForCheckout,
  acquireTestRunLock,
  registerLockCleanup,
};
