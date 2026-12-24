'use strict';

// Checkout state for tests/run-all.js, split out to keep the runner under the
// 800-line ceiling. Every function expects an env that the runner has already
// stripped of inherited Git overrides (GIT_DIR, ...).

const { spawnSync } = require('node:child_process');

const COMMIT_SHA = /^[a-f0-9]{40}$/i;

function parsePorcelainV1Z(raw) {
  if (!raw) return [];
  const tokens = String(raw).split('\0');
  const paths = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (xy.includes('R') || xy.includes('C')) {
      const originalPath = tokens[index + 1];
      index += 1;
      if (originalPath && filePath) paths.push(`${originalPath} -> ${filePath}`);
      else if (filePath) paths.push(filePath);
    } else if (filePath) {
      paths.push(filePath);
    }
  }
  return [...new Set(paths)].sort();
}

function inspectCheckoutCleanliness(root, cleanEnv) {
  const probe = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, env: cleanEnv, encoding: 'utf8' });
  if (probe.status !== 0 || probe.stdout.trim() !== 'true') {
    return { clean: true, dirtyPaths: [] };
  }
  const status = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    cwd: root,
    env: cleanEnv,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (status.status !== 0) {
    return { clean: false, dirtyPaths: [] };
  }
  const dirtyPaths = parsePorcelainV1Z(status.stdout);
  return { clean: dirtyPaths.length === 0, dirtyPaths };
}

// The machine-readable line the delivery gate binds a local test log to (#1826):
// "HEAD: <sha>" on a clean tree, "HEAD: <sha> (dirty)" otherwise, or null when
// the git head cannot be read.
function readHeadLine(root, cleanEnv) {
  const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, env: cleanEnv, encoding: 'utf8' });
  const sha = head.status === 0 ? head.stdout.trim() : '';
  if (!COMMIT_SHA.test(sha)) return null;
  const { clean } = inspectCheckoutCleanliness(root, cleanEnv);
  return `HEAD: ${sha.toLowerCase()}${clean ? '' : ' (dirty)'}`;
}

module.exports = {
  parsePorcelainV1Z,
  inspectCheckoutCleanliness,
  readHeadLine,
};
