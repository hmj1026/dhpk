'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isInside } = require('./bounded-filesystem');

function isSafeRelativePath(value) {
  return typeof value === 'string'
    && value.length > 0
    && !value.includes('\0')
    && !value.includes('\\')
    && !path.posix.isAbsolute(value)
    && !/^[A-Za-z]:[\\/]/.test(value)
    && path.posix.normalize(value) === value
    && value !== '.'
    && value !== '..'
    && !value.startsWith('../');
}

function readPhysicalFile(root, relativePath) {
  if (!isSafeRelativePath(relativePath)) throw new Error(`standalone dependency path is unsafe: ${relativePath}`);
  const resolvedRoot = fs.realpathSync(root);
  const candidate = path.resolve(resolvedRoot, ...relativePath.split('/'));
  if (!isInside(resolvedRoot, candidate)) throw new Error(`standalone dependency path escapes source root: ${relativePath}`);
  let cursor = resolvedRoot;
  for (const part of relativePath.split('/')) {
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink()) throw new Error(`standalone dependency path contains a symlink: ${relativePath}`);
  }
  const stat = fs.lstatSync(candidate);
  if (!stat.isFile()) throw new Error(`standalone dependency is not a regular file: ${relativePath}`);
  return { path: candidate, content: fs.readFileSync(candidate), mode: stat.mode & 0o7777 };
}

const NATIVE_AGENT_TRAP_FILES = Object.freeze([
  'agent-traps/_common/prompt-defense.md',
  'agent-traps/_common/trap-sheet-loader.md',
  'agent-traps/_common/cli-prompt-composition.md',
  'agent-traps/_common/cli-worker-contract.md',
  'agent-traps/_common/build-resolver-skeleton.md',
  'agent-traps/build-resolver/python.md',
  'agent-traps/build-resolver/rust.md',
  'agent-traps/build-resolver/swift.md',
  'agent-traps/e2e-runner/playwright.md',
]);

function collectNativeAgentTrapAssets({ root } = {}) {
  if (!root || !fs.existsSync(root)) return [];
  const assets = [];
  for (const relative of NATIVE_AGENT_TRAP_FILES) {
    const candidate = path.resolve(root, ...relative.split('/'));
    if (!fs.existsSync(candidate)) continue;
    const file = readPhysicalFile(root, relative);
    assets.push({
      stableId: `native-agent-trap:${relative}`,
      source: relative,
      destination: relative,
      path: file.path,
      content: file.content,
      mode: file.mode,
    });
  }
  return assets;
}

module.exports = {
  NATIVE_AGENT_TRAP_FILES,
  collectNativeAgentTrapAssets,
};
