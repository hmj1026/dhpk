'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadPolicy, validateProfile, matchesProtectedPath } = require('./agent-safety-policy');
const { scanWorkspace } = require('./dhpk-check-paths');

const PROFILE = 'dhpk-agent-safety';
const unique = (values) => [...new Set(values)];

function classifyProtected(pattern) {
  if (/[\[\]{}!@+]/.test(pattern)) throw new Error('codex cannot enforce glob ' + pattern);
  if (pattern.endsWith('/**')) {
    const base = pattern.slice(0, -3);
    if (!base || /[*?]/.test(base)) throw new Error('codex cannot enforce glob ' + pattern);
    return { kind: 'literal', relative: base };
  }
  if (/[*?]/.test(pattern)) return { kind: 'workspaceGlob', pattern };
  return { kind: 'literal', relative: pattern };
}

function tomEscape(value) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function projectCodex(input) {
  const workspace = fs.realpathSync(input.workspace);
  const policy = loadPolicy(input.policy);
  validateProfile(input.profile);

  const literalRelatives = new Set();
  const workspaceGlobs = new Set();
  for (const entry of policy.protected) {
    const classified = classifyProtected(entry);
    if (classified.kind === 'literal') literalRelatives.add(classified.relative);
    else workspaceGlobs.add(classified.pattern);
  }

  const matches = scanWorkspace(workspace, (name) => matchesProtectedPath(policy, name));
  for (const name of unique([...literalRelatives, ...matches])) {
    literalRelatives.add(name);
  }

  const denies = {};
  for (const name of [...literalRelatives].sort()) {
    denies[path.join(workspace, name)] = 'deny';
  }

  const workspace_roots = {};
  for (const pattern of [...workspaceGlobs].sort()) {
    workspace_roots[pattern] = 'none';
  }

  return {
    default_permissions: PROFILE,
    filesystem: { denies },
    workspace_roots,
  };
}

function formatCodexProfile(projection) {
  const lines = [`default_permissions = "${tomEscape(projection.default_permissions)}"`, ''];
  const entries = Object.entries(projection.filesystem.denies).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length > 0) {
    lines.push(`[permissions.${projection.default_permissions}.filesystem]`);
    for (const [target, mode] of entries) {
      lines.push(`"${tomEscape(target)}" = "${mode}"`);
    }
    lines.push('');
  }
  const globs = Object.entries(projection.workspace_roots).sort(([a], [b]) => a.localeCompare(b));
  if (globs.length > 0) {
    lines.push(`[permissions.${projection.default_permissions}.filesystem.":workspace_roots"]`);
    for (const [pattern, mode] of globs) {
      lines.push(`"${tomEscape(pattern)}" = "${mode}"`);
    }
    lines.push('');
  }
  return lines.join('\n').replace(/\n+$/, '\n');
}

module.exports = { PROFILE, projectCodex, formatCodexProfile };