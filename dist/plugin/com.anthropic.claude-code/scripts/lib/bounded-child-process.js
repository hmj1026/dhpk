'use strict';

const { spawnSync } = require('node:child_process');
const { terminateProcessGroup } = require('./terminate-process-group');
const { environmentOutsideProject } = require('./host-executable');

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

function runNodeTest(file, { env = process.env, timeoutMs = 60000, captureOutput = false, preload = null } = {}) {
  const detached = process.platform !== 'win32';
  const result = spawnSync(process.execPath, [...(preload ? ['--require', preload] : []), file], {
    stdio: captureOutput ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env,
    maxBuffer: captureOutput ? MAX_CAPTURE_BYTES : undefined,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    detached,
  });

  // spawnSync's timeout only targets the direct child.  A timed-out test can
  // have spawned grandchildren (or a child that ignores SIGTERM), so clean up
  // its process group only on the timeout/error path.  Killing a group after a
  // successful child exit can race with a deliberately short-lived descendant
  // that is still flushing output; the outer verified cgroup owns that normal
  // completion boundary. ESRCH simply means the group already exited.
  const timedOut = Boolean(result.error) || result.status === null;
  if (detached && result.pid && timedOut) {
    terminateProcessGroup(result.pid, 'SIGTERM');
    terminateProcessGroup(result.pid, 'SIGKILL');
  }
  if (captureOutput) {
    return {
      ...result,
      stdout: String(result.stdout || ''),
      stderr: String(result.stderr || ''),
    };
  }
  return result;
}

function runGit(root, args, env = process.env) {
  // Git's "not a git repository" text is localized. Force the C locale so
  // callers can match that stderr without depending on the process locale.
  const gitEnv = { ...env, LC_ALL: 'C', LANG: 'C', LC_MESSAGES: 'C' };
  const result = spawnSync('git', ['-C', root, ...(Array.isArray(args) ? args : [])], {
    encoding: 'utf8',
    env: environmentOutsideProject(gitEnv, { projectRoot: root }),
  });
  return {
    status: result.status,
    stderr: String(result.stderr || ''),
    error: result.error || null,
  };
}

module.exports = { runNodeTest, terminateProcessGroup, runGit };
