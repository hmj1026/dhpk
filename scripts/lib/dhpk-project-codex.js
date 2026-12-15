'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  loadPolicy, validateProfile, matchesProtectedPath,
  allowedResourcePaths, canonicalizeRoots, normalizePattern, isWithin,
} = require('./agent-safety-policy');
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

function pathLiteralBase(pattern) {
  if (pattern.endsWith('/**')) {
    const base = pattern.slice(0, -3);
    if (!base || /[*?[\]{}]/.test(base)) throw new Error('codex cannot enforce glob ' + pattern);
    return base;
  }
  if (/[*?[\]{}]/.test(pattern)) throw new Error('codex cannot enforce glob ' + pattern);
  return pattern;
}

function codexPackagesRoot(home) {
  const configured = process.env.CODEX_HOME;
  const codexHome = configured && path.isAbsolute(configured) ? configured : path.join(home, '.codex');
  const packages = path.join(codexHome, 'packages');
  try {
    return fs.realpathSync(packages);
  } catch {
    return packages;
  }
}

function tomEscape(value) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function projectCodex(input) {
  const { home, profile, agent } = input;
  const workspace = fs.realpathSync(input.workspace);
  const policy = loadPolicy(input.policy);
  validateProfile(profile);

  for (const pattern of policy.writable) {
    if (pattern !== '**') throw new Error('codex cannot narrow writable ' + pattern);
  }

  const reads = policy.read.map((pattern) => {
    let root;
    try {
      root = normalizePattern(pathLiteralBase(pattern), workspace, home);
    } catch {
      throw new Error('codex cannot map read grant ' + pattern);
    }
    return { pattern, root, subtree: pattern.endsWith('/**') };
  });

  const roots = (entries) => {
    const paths = canonicalizeRoots(entries, workspace, home, fs.realpathSync, false);
    if (!paths || paths.some((name) => !name.startsWith('/'))) throw new Error('unresolvable profile paths');
    return paths;
  };
  const runtime = roots(profile.runtimeRead ?? []);
  const resources = roots(allowedResourcePaths(policy, profile, agent, ['state', 'token', 'cache']));
  const outside = resources.filter((name) => !isWithin(workspace, name));
  for (const name of outside) {
    const readable = runtime.some((root) => isWithin(root, name))
      || reads.some(({ root, subtree }) => subtree ? isWithin(root, name)
        : root === name && fs.statSync(name, { throwIfNoEntry: false })?.isFile());
    if (!readable || isWithin(name, workspace)) {
      throw new Error('codex cannot map read grant for outside path ' + name);
    }
  }

  const aliases = (profile.runtimeRead ?? []).map((name) => normalizePattern(name, workspace, home));
  if (aliases.some((name, index) => roots([name])[0] !== runtime[index])) {
    throw new Error('ambiguous runtimeRead path');
  }
  const allowRead = unique([workspace, ...reads.map(({ root }) => root), ...aliases, ...runtime, ...outside]);
  for (const name of allowRead) {
    if (/[*?{}\[\]\\]/.test(name)) throw new Error('ambiguous codex allow path ' + name);
  }

  const packagesRoot = codexPackagesRoot(home);
  const runtimeBinary = (() => {
    const candidate = path.join(packagesRoot, 'standalone/current/bin/codex');
    try {
      return fs.realpathSync(candidate);
    } catch {
      return candidate;
    }
  })();
  if (!allowRead.some((root) => isWithin(root, runtimeBinary) || isWithin(root, packagesRoot))) {
    throw new Error('codex runtime path not granted: ' + packagesRoot);
  }

  const literalRelatives = new Set();
  const workspaceGlobs = new Set();
  for (const entry of policy.protected) {
    const classified = classifyProtected(entry);
    if (classified.kind === 'literal') literalRelatives.add(classified.relative);
    else workspaceGlobs.add(classified.pattern);
  }

  const matches = scanWorkspace(workspace, (name) => matchesProtectedPath(policy, name));
  for (const name of unique([...literalRelatives, ...matches])) literalRelatives.add(name);

  const workspaceWritable = policy.writable.includes('**');
  const policyFile = path.join(workspace, '.agent-safety.json');
  const grants = { ':minimal': 'read' };
  for (const name of allowRead) {
    if (name === workspace) grants[name] = workspaceWritable ? 'write' : 'read';
    else grants[name] = 'read';
  }
  if (workspaceWritable) grants[policyFile] = 'read';

  const denies = {};
  for (const name of [...literalRelatives].sort()) denies[path.join(workspace, name)] = 'deny';

  const workspace_roots = {};
  for (const pattern of [...workspaceGlobs].sort()) workspace_roots[pattern] = 'none';

  return {
    default_permissions: PROFILE,
    filesystem: { grants, denies },
    workspace_roots,
  };
}

function formatCodexProfile(projection) {
  const lines = [`default_permissions = "${tomEscape(projection.default_permissions)}"`, ''];
  const grantEntries = Object.entries(projection.filesystem.grants).sort(([a], [b]) => {
    if (a === ':minimal') return -1;
    if (b === ':minimal') return 1;
    return a.localeCompare(b);
  });
  const denyEntries = Object.entries(projection.filesystem.denies).sort(([a], [b]) => a.localeCompare(b));
  if (grantEntries.length > 0 || denyEntries.length > 0) {
    lines.push(`[permissions.${projection.default_permissions}.filesystem]`);
    for (const [target, mode] of grantEntries) {
      const key = target.startsWith(':') ? `":${target.slice(1)}"` : `"${tomEscape(target)}"`;
      lines.push(`${key} = "${mode}"`);
    }
    for (const [target, mode] of denyEntries) {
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