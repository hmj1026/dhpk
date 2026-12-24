'use strict';

// Copy a tree with every symlink replaced by its target's content, at any
// depth. The raw fs.cpSync dereference option keeps nested symlinks on Node
// versions before 26, so a copy made that way can still point into the
// checkout, and an installer then rejects it as a source that escapes the
// plugin root (ADR 0038). File and directory modes are kept so copied scripts
// stay executable. validate-js-guardrails rejects the raw option.

const fs = require('node:fs');
const path = require('node:path');

const MODE_BITS = 0o7777;

function isWithin(candidate, directory) {
  return candidate === directory || candidate.startsWith(path.join(directory, path.sep));
}

// The real path of a path whose last parts may not exist yet.
function plannedRealPath(target) {
  const resolved = path.resolve(target);
  if (fs.existsSync(resolved)) return fs.realpathSync(resolved);
  return path.join(plannedRealPath(path.dirname(resolved)), path.basename(resolved));
}

// openDirectories holds the real paths of the directories that the current
// branch of the recursion is copying.
function copyEntry(source, destination, { realDestination, openDirectories }) {
  const stat = fs.statSync(source);
  if (stat.isDirectory()) {
    const real = fs.realpathSync(source);
    if (openDirectories.some((open) => isWithin(open, real))) {
      throw new Error(`symlink cycle: ${source} points to its own parent directory ${real}`);
    }
    if (isWithin(realDestination, real)) {
      throw new Error(`cannot copy ${source}: the destination ${realDestination} is inside the source ${real}`);
    }
    const existed = fs.existsSync(destination);
    fs.mkdirSync(destination, { recursive: true });
    const context = { realDestination, openDirectories: [...openDirectories, real] };
    for (const name of fs.readdirSync(source)) {
      copyEntry(path.join(source, name), path.join(destination, name), context);
    }
    // After the children, so a read-only source directory can still be filled.
    if (!existed) fs.chmodSync(destination, stat.mode & MODE_BITS);
    return;
  }
  // A FIFO would block the copy, and a socket or device has no content.
  if (!stat.isFile()) throw new Error(`cannot copy ${source}: not a regular file or directory`);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
  fs.chmodSync(destination, stat.mode & MODE_BITS);
}

function copyDereferenced(source, destination) {
  copyEntry(source, destination, { realDestination: plannedRealPath(destination), openDirectories: [] });
}

module.exports = { copyDereferenced };
