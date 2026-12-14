'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  loadPolicy, validateProfile, matchesProtectedPath, parseNetwork,
  allowedResourcePaths, canonicalizeRoots, normalizePattern, isWithin,
} = require('./agent-safety-policy');
const { scanWorkspace } = require('./dhpk-check-paths');

const unique = (values) => [...new Set(values)];

function domains(policy, profile) {
  const result = new Set();
  for (const entry of policy.network) {
    const rule = parseNetwork(entry, 'network');
    for (const grant of profile.network) {
      const limit = parseNetwork(grant, 'network');
      if (rule.host !== limit.host) continue;
      if (rule.port && limit.port && rule.port !== limit.port) continue;
      const port = rule.port ?? limit.port;
      result.add(port === null ? rule.host : rule.host + ':' + port);
    }
  }
  return [...result];
}

function pathLiteralBase(pattern) {
  if (pattern.endsWith('/**')) {
    const base = pattern.slice(0, -3);
    if (!base || /[*?[\]{}]/.test(base)) throw new Error('claude cannot enforce post-launch glob ' + pattern);
    return base;
  }
  if (/[*?[\]{}]/.test(pattern)) throw new Error('claude cannot enforce glob ' + pattern);
  return pattern;
}

function projectClaude(input) {
  const { home, profile, agent } = input;
  const workspace = fs.realpathSync(input.workspace);
  const policy = loadPolicy(input.policy);
  validateProfile(profile);
  if (agent !== undefined && (typeof agent !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(agent))) {
    throw new Error('usage: dhpk project claude [--print] [--agent NAME]');
  }

  for (const pattern of policy.writable) {
    if (pattern !== '**') throw new Error('claude cannot narrow writable ' + pattern);
  }
  const workspaceWritable = policy.writable.includes('**');

  const protectedRoots = policy.protected.map(pathLiteralBase);
  const reads = policy.read.map((pattern) => {
    let root;
    try {
      root = normalizePattern(pathLiteralBase(pattern), workspace, home);
    } catch {
      throw new Error('claude cannot map read grant ' + pattern);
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
      throw new Error('claude cannot map read grant for outside path ' + name);
    }
  }

  const matches = scanWorkspace(workspace, (name) => matchesProtectedPath(policy, name));
  const denied = unique([...protectedRoots, ...matches].map((name) => path.join(workspace, name)));
  const policyFile = path.join(workspace, '.agent-safety.json');

  const aliases = (profile.runtimeRead ?? []).map((name) => normalizePattern(name, workspace, home));
  if (aliases.some((name, index) => roots([name])[0] !== runtime[index])) {
    throw new Error('ambiguous runtimeRead path');
  }
  const allowRead = unique([workspace, ...reads.map(({ root }) => root), ...aliases, ...runtime, ...outside]);
  for (const name of allowRead) {
    if (/[*?{}\[\]\\]/.test(name)) throw new Error('ambiguous claude allow path ' + name);
  }

  const denyWrite = workspaceWritable
    ? unique([...denied, policyFile])
    : unique([...denied, policyFile, workspace]);
  const allowWrite = workspaceWritable ? [workspace] : [];
  const credentials = denied.map((name) => ({ path: name, mode: 'deny' }));
  const readDeny = denied.map((name) => 'Read(/' + name + ')');

  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      filesystem: {
        denyRead: unique(['/', ...denied]),
        allowRead,
        denyWrite,
        allowWrite,
      },
      credentials: { files: credentials },
      network: { allowedDomains: domains(policy, profile) },
    },
    permissions: { deny: readDeny },
  };
}

module.exports = { projectClaude };