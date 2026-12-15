'use strict';

// Exports the Portable Core package (dist/plugin by default) to a temporary
// directory without Python bytecode. Hooks cache bytecode in the package they
// run from (ADR 0047), so the live directory of a checkout in use holds
// _lib/__pycache__ while the provenance validation, which does not skip
// bytecode on purpose, rejects it. Tests and the local package gate validate
// this export instead; the CI release gate validates the real directory.
//
// Only __pycache__ directories and bytecode files are left out, using the same
// predicate the content fingerprint uses. The export is built once per source
// and removed when the process exits.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isBytecodeName } = require('./content-fingerprint');

const DEFAULT_SOURCE = path.join(__dirname, '..', '..', 'dist', 'plugin');
const EXPORTS = new Map();
let exitHookInstalled = false;

function removeExports() {
  for (const directory of EXPORTS.values()) fs.rmSync(directory, { recursive: true, force: true });
  EXPORTS.clear();
}

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', removeExports);
}

function exportPortableCore({ source = DEFAULT_SOURCE } = {}) {
  const resolved = path.resolve(source);
  if (EXPORTS.has(resolved)) return EXPORTS.get(resolved);
  // The validator refuses a package root with a symlinked ancestor, so the
  // export lives under a physical temp root.
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-portable-core-export-'));
  EXPORTS.set(resolved, tmp);
  installExitHook();
  fs.cpSync(resolved, tmp, {
    recursive: true,
    dereference: false,
    filter: (entry) => !isBytecodeName(path.basename(entry)),
  });
  return tmp;
}

module.exports = { exportPortableCore };
