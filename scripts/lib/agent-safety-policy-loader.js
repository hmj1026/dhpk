'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { spawnSync } = require('node:child_process');
const { loadPolicy } = require('./agent-safety-policy');

// These mirror credential_policy.py's basename defaults and template exceptions.
const DEFAULT_PROTECTED_PATHS = Object.freeze([
  '.env', '.env.*', 'my.cnf', 'debian.cnf', '*.pem', 'id_rsa*', 'credentials*',
]);
const DEFAULT_TEMPLATE_EXEMPTIONS = Object.freeze([
  '.env.example', '.env.sample', '.env.dist', '.env.template',
]);

const DEFAULT_POLICY = Object.freeze({
  version: 1,
  protected: DEFAULT_PROTECTED_PATHS,
  writable: Object.freeze([]),
  read: Object.freeze([]),
  network: Object.freeze([]),
  env: Object.freeze([]),
  capabilities: Object.freeze([]),
});

function fail(message) {
  const error = new Error(message);
  error.code = 'INCOMPLETE_SCAN';
  throw error;
}

function runGit(repositoryRoot, args, deadline) {
  const options = {
    cwd: repositoryRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  };
  if (Number.isFinite(deadline)) {
    const remainingMs = Math.floor(deadline - performance.now());
    if (remainingMs <= 0) fail('scan time limit exceeded');
    options.timeout = remainingMs;
  }
  const result = spawnSync('git', args, options);
  if (result.error || result.status !== 0) fail('git operation failed');
  return result.stdout;
}

function loadWorkspacePolicy(workspace, { deadline = Number.POSITIVE_INFINITY } = {}) {
  let workspaceRoot;
  try {
    workspaceRoot = fs.realpathSync(workspace);
    if (!fs.statSync(workspaceRoot).isDirectory()) fail('workspace is not a directory');
  } catch (_) {
    fail('workspace cannot be resolved');
  }

  let repositoryRoot;
  try {
    repositoryRoot = fs.realpathSync(runGit(workspaceRoot, ['rev-parse', '--show-toplevel'], deadline).trimEnd());
  } catch (_) {
    fail('workspace is not in a readable git repository');
  }
  runGit(repositoryRoot, ['rev-parse', '--verify', 'HEAD^{commit}'], deadline);

  const workspaceFromRootNative = path.relative(repositoryRoot, workspaceRoot);
  if (workspaceFromRootNative === '..' || workspaceFromRootNative.startsWith(`..${path.sep}`)
    || path.isAbsolute(workspaceFromRootNative)) {
    fail('workspace is outside the git repository');
  }
  const workspaceFromRoot = workspaceFromRootNative.split(path.sep).join('/');
  const policyPath = workspaceFromRoot
    ? `${workspaceFromRoot}/.agent-safety.json`
    : '.agent-safety.json';
  const treeEntry = runGit(repositoryRoot, ['ls-tree', '-z', 'HEAD', '--', policyPath], deadline)
    .split('\0')
    .find(Boolean);

  if (!treeEntry) {
    return {
      workspaceRoot,
      repositoryRoot,
      workspaceFromRoot,
      source: 'default',
      policy: loadPolicy(DEFAULT_POLICY),
    };
  }

  const tab = treeEntry.indexOf('\t');
  if (tab < 0) fail('committed policy entry is invalid');
  const [mode, type, objectId] = treeEntry.slice(0, tab).split(' ');
  if (type !== 'blob' || !/^[0-9a-f]{40,64}$/.test(objectId || '')) {
    fail('committed policy is not a blob');
  }
  const serializedPolicy = runGit(repositoryRoot, ['cat-file', 'blob', objectId], deadline);
  let parsedPolicy;
  try {
    parsedPolicy = JSON.parse(serializedPolicy);
  } catch (_) {
    fail('committed policy is invalid JSON');
  }

  let policy;
  try {
    policy = loadPolicy(parsedPolicy);
  } catch (_) {
    fail('committed policy is invalid');
  }
  return {
    workspaceRoot,
    repositoryRoot,
    workspaceFromRoot,
    source: 'committed',
    mode,
    policy,
  };
}

module.exports = {
  DEFAULT_PROTECTED_PATHS,
  DEFAULT_TEMPLATE_EXEMPTIONS,
  loadWorkspacePolicy,
};
