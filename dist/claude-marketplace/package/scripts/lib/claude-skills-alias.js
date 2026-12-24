'use strict';

// The `.claude/skills` directory alias: its link kind, its git tracking and the
// remediation that converts it. Subprocess execution stays in
// bounded-child-process.js; this module only maps that runner's result onto
// tracked / untracked / unknown.

const path = require('node:path');
const boundedChildProcess = require('./bounded-child-process');
const boundedFilesystem = require('./bounded-filesystem');
const planBoundary = require('./plan-boundary-envelope');

const DIRECTORY_ALIAS_TRADEOFF = 'A skill added later under .agents/skills no longer appears in Claude automatically.';

function gitTrackingOfSkillsLink(projectRoot, env = process.env) {
  const unknown = { state: 'unknown', reason: 'GIT_TRACKING_UNKNOWN' };
  // One spawn: ls-files exits 0 (tracked), 1 (untracked), or 128 with
  // "not a git repository" outside any work tree.
  const listed = boundedChildProcess.runGit(
    projectRoot,
    ['ls-files', '--error-unmatch', '--', '.claude/skills'],
    env,
  );
  if (listed.error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (listed.error);
    return code === 'ENOENT' ? { state: 'unknown', reason: 'GIT_UNAVAILABLE' } : unknown;
  }
  if (listed.status === 0) return { state: 'tracked' };
  if (listed.status === 1) return { state: 'untracked' };
  if (/not a git repository/i.test(`${listed.stderr || ''}`)) return { state: 'untracked' };
  return unknown;
}

function classifySkillsLink(projectRoot) {
  try {
    return boundedFilesystem.classifyClaudeSkillsLink(projectRoot);
  } catch (_) {
    return null;
  }
}

function trackingOfSkillsLink(projectRoot, env) {
  try {
    // Through the exports, so a test can count the git calls.
    return module.exports.gitTrackingOfSkillsLink(projectRoot, env);
  } catch (_) {
    return { state: 'unknown', reason: 'GIT_TRACKING_UNKNOWN' };
  }
}

/** @param {{ projectRoot?: string, root?: string, tracked?: boolean }} [options] */
function claudeSkillsDirectoryAliasRemediation({ projectRoot, root, tracked = false } = {}) {
  const script = path.join(root, 'scripts', 'claude-duplicate-remediation.js');
  const preview = ['node', script, '--project-root', projectRoot, '--preview', '--json'];
  const apply = ['node', script, '--project-root', projectRoot, '--apply', '--json'];
  if (tracked) apply.push('--replace-tracked-symlink');
  const command = (args) => args.map(planBoundary.shellWord).join(' ');
  const optIn = 'A git-tracked .claude/skills symlink is not replaced unless --replace-tracked-symlink is passed.';
  return [
    planBoundary.remediation('manual-inspection',
      `Preview converting the .claude/skills directory symlink into one symlink per retained skill. Preview does not write files. ${optIn} ${DIRECTORY_ALIAS_TRADEOFF}`,
      { command: command(preview) }),
    planBoundary.remediation('update',
      `Apply that conversion explicitly. Receipt-owned skills provided by the enabled dhpk@dhpk plugin are omitted; project-owned skills, other receipt-owned skills, and skill directories with unknown files are kept. ${optIn} ${DIRECTORY_ALIAS_TRADEOFF}`,
      { command: command(apply) }),
  ];
}

// Link kind plus git tracking, with no plugin-state gate. Status uses this
// because duplicate evidence already implies a loaded plugin.
/** @param {{ projectRoot?: string, env?: NodeJS.ProcessEnv, root?: string }} [options] */
function inspectClaudeSkillsAliasTracking({ projectRoot, env = process.env, root } = {}) {
  if (!projectRoot || typeof projectRoot !== 'string') return null;
  const link = classifySkillsLink(projectRoot);
  if (!link || link.kind !== 'alias') return null;
  const tracking = trackingOfSkillsLink(projectRoot, env);
  const tracked = tracking.state === 'tracked';
  return {
    link, tracking, tracked,
    ...(root ? { remediation: claudeSkillsDirectoryAliasRemediation({ projectRoot, root, tracked }) } : {}),
  };
}

module.exports = {
  DIRECTORY_ALIAS_TRADEOFF,
  gitTrackingOfSkillsLink,
  classifySkillsLink,
  trackingOfSkillsLink,
  claudeSkillsDirectoryAliasRemediation,
  inspectClaudeSkillsAliasTracking,
};
