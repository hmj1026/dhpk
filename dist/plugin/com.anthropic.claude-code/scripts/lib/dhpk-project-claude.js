'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  loadPolicy, validateProfile, matchesProtectedPath, parseNetwork,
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

function protectedLiteralBase(pattern) {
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

  const protectedRoots = policy.protected.map(protectedLiteralBase);
  const matches = scanWorkspace(workspace, (name) => matchesProtectedPath(policy, name));
  const denied = unique([...protectedRoots, ...matches].map((name) => path.join(workspace, name)));
  const policyFile = path.join(workspace, '.agent-safety.json');

  const writable = policy.writable.map((pattern) => {
    if (pattern === '**') return workspace;
    const base = protectedLiteralBase(pattern);
    const target = path.join(workspace, base);
    if (path.relative(workspace, target) !== base) {
      throw new Error('claude cannot safely bind writable ' + pattern);
    }
    return target;
  });

  const denyWrite = unique([...denied, policyFile]);
  const credentials = denied.map((name) => ({ path: name, mode: 'deny' }));
  const readDeny = denied.map((name) => 'Read(/' + name + ')');

  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      filesystem: {
        denyRead: unique(['/', ...denied]),
        denyWrite,
        allowWrite: unique([...writable]),
      },
      credentials: { files: credentials },
      network: { allowedDomains: domains(policy, profile) },
    },
    permissions: { deny: readDeny },
  };
}

module.exports = { projectClaude };