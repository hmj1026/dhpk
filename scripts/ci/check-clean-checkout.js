#!/usr/bin/env node
'use strict';

// Clean-tree precondition for `npm run check:generated`.
// Runs at the head of the check:generated chain before any generated-artifact
// comparison so uncommitted working trees fail immediately with a clear
// precondition message listing the dirty paths instead of failing late at
// `check:packages` or looking like a content mismatch.

const path = require('node:path');
const { listDirtyCheckoutPaths } = require('../lib/platform-provenance');

const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');
const DIRTY_PATH_LIMIT = 50;
const GIT_ENV_OVERRIDES = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
]);

function stripGitEnv(sourceEnv = process.env) {
  const env = { ...sourceEnv };
  for (const key of GIT_ENV_OVERRIDES) delete env[key];
  return env;
}

function parseArgs(argv = process.argv.slice(2)) {
  let root = DEFAULT_ROOT;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--repo-root') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        return { ok: false, status: 2, error: '--repo-root requires a path' };
      }
      root = path.resolve(value);
      index += 1;
    } else if (arg.startsWith('--repo-root=')) {
      const value = arg.slice('--repo-root='.length);
      if (!value) return { ok: false, status: 2, error: '--repo-root requires a path' };
      root = path.resolve(value);
    } else {
      return { ok: false, status: 2, error: `unknown argument '${arg}'` };
    }
  }
  return { ok: true, root };
}

function formatDirtyCheckoutMessage(dirtyPaths, { limit = DIRTY_PATH_LIMIT } = {}) {
  const shown = dirtyPaths.slice(0, limit);
  const remainder = dirtyPaths.length - shown.length;
  const lines = [
    'PRECONDITION FAILED [check:generated]: working tree has uncommitted changes; commit first before running generated-artifact checks.',
    `Dirty paths (${dirtyPaths.length}):`,
    ...shown.map((dirtyPath) => `  - ${dirtyPath}`),
  ];
  if (remainder > 0) lines.push(`  - (+${remainder} more)`);
  return lines.join('\n');
}

function checkCleanCheckout(root, { env = process.env } = {}) {
  const dirtyPaths = listDirtyCheckoutPaths(root, { env: stripGitEnv(env) });
  return { ok: dirtyPaths.length === 0, dirtyPaths };
}

function main(argv = process.argv.slice(2), { env = process.env, log = console.log, error = console.error } = {}) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    error(`check-clean-checkout: ${parsed.error}`);
    return parsed.status;
  }
  let result;
  try {
    result = checkCleanCheckout(parsed.root, { env });
  } catch (err) {
    error(`PRECONDITION FAILED [check:generated]: ${err.message}`);
    return 1;
  }
  if (!result.ok) {
    error(formatDirtyCheckoutMessage(result.dirtyPaths));
    return 1;
  }
  log('PASS [check-clean-checkout]: working tree is clean.');
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  DIRTY_PATH_LIMIT,
  parseArgs,
  formatDirtyCheckoutMessage,
  checkCleanCheckout,
  main,
};
