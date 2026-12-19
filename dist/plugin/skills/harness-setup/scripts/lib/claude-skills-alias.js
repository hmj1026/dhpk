'use strict';

// Skills-specific git tracking for the `.claude/skills` directory alias.
// Subprocess execution stays in bounded-child-process.js; this module only
// maps that runner's result onto tracked / untracked / unknown.

const boundedChildProcess = require('./bounded-child-process');

function gitTrackingOfSkillsLink(projectRoot, env = process.env) {
  const unknown = { state: 'unknown', reason: 'GIT_TRACKING_UNKNOWN' };
  // One spawn: ls-files exits 0 (tracked), 1 (untracked), or 128 with
  // "not a git repository" outside any work tree.
  const listed = boundedChildProcess.runGit(
    projectRoot,
    ['ls-files', '--error-unmatch', '--', '.claude/skills'],
    env,
  );
  if (listed.error) return listed.error.code === 'ENOENT' ? { state: 'unknown', reason: 'GIT_UNAVAILABLE' } : unknown;
  if (listed.status === 0) return { state: 'tracked' };
  if (listed.status === 1) return { state: 'untracked' };
  if (/not a git repository/i.test(`${listed.stderr || ''}`)) return { state: 'untracked' };
  return unknown;
}

module.exports = { gitTrackingOfSkillsLink };
