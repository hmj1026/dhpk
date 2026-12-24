'use strict';

// Copy a tree with every symlink replaced by its target's content, at any
// depth. The raw fs.cpSync dereference option keeps nested symlinks on Node
// versions before 26, so a copy made that way can still point into the
// checkout, and an installer then rejects it as a source that escapes the
// plugin root (ADR 0038). File and directory modes are kept so copied scripts
// stay executable. validate-js-guardrails rejects the raw option.

const fs = require('node:fs');
const path = require('node:path');

// openDirectories holds the real paths of the directories that the current
// branch of the recursion is copying.
function copyEntry(source, destination, openDirectories) {
  const stat = fs.statSync(source);
  if (!stat.isDirectory()) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
    fs.chmodSync(destination, stat.mode & 0o777);
    return;
  }
  const real = fs.realpathSync(source);
  const prefix = path.join(real, path.sep);
  if (openDirectories.some((open) => open === real || open.startsWith(prefix))) {
    throw new Error(`symlink cycle: ${source} points to its own parent directory ${real}`);
  }
  const existed = fs.existsSync(destination);
  fs.mkdirSync(destination, { recursive: true });
  for (const name of fs.readdirSync(source)) {
    copyEntry(path.join(source, name), path.join(destination, name), [...openDirectories, real]);
  }
  // After the children, so a read-only source directory can still be filled.
  if (!existed) fs.chmodSync(destination, stat.mode & 0o777);
}

function copyDereferenced(source, destination) {
  copyEntry(source, destination, []);
}

module.exports = { copyDereferenced };
