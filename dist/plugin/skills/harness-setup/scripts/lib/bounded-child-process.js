'use strict';

const { spawnSync } = require('node:child_process');
const { terminateProcessGroup } = require('./terminate-process-group');

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

function runNodeTest(file, { env = process.env, timeoutMs = 60000, captureOutput = false } = {}) {
  const detached = process.platform !== 'win32';
  const result = spawnSync(process.execPath, [file], {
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

function gitTrackingOfSkillsLink(projectRoot, env = process.env) {
  // Git's "not a git repository" text is localized. Force the C locale so a
  // temp project outside any work tree is untracked, not GIT_TRACKING_UNKNOWN.
  const gitEnv = { ...env, LC_ALL: 'C', LANG: 'C', LC_MESSAGES: 'C' };
  const inside = spawnSync('git', ['-C', projectRoot, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', env: gitEnv });
  if (inside.error) return { state: 'unknown', reason: inside.error.code === 'ENOENT' ? 'GIT_UNAVAILABLE' : 'GIT_TRACKING_UNKNOWN' };
  if (inside.status !== 0) {
    const text = `${inside.stderr || ''}${inside.stdout || ''}`;
    if (/not a git repository/i.test(text)) return { state: 'untracked' };
    return { state: 'unknown', reason: 'GIT_TRACKING_UNKNOWN' };
  }
  const listed = spawnSync('git', ['-C', projectRoot, 'ls-files', '--error-unmatch', '--', '.claude/skills'], { encoding: 'utf8', env: gitEnv });
  if (listed.error) return { state: 'unknown', reason: 'GIT_TRACKING_UNKNOWN' };
  if (listed.status === 0) return { state: 'tracked' };
  if (listed.status === 1) return { state: 'untracked' };
  return { state: 'unknown', reason: 'GIT_TRACKING_UNKNOWN' };
}

module.exports = { runNodeTest, terminateProcessGroup, gitTrackingOfSkillsLink };
