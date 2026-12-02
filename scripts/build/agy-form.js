'use strict';

// The AGY form of the Host extension content at the package root: agents/,
// rules/ and the support directories those agents read. It reuses the AGY
// compiler's in-memory render and keeps only what AGY does not take from the
// shared package: skills/ come from core-skills, the manifest from manifests,
// and the receipts carry the commit, so none of them are emitted here.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compileAgyPluginPackage } = require('../lib/agy-plugin-package');

const ROOT = path.join(__dirname, '..', '..');
// The compiler requires a commit; nothing kept here depends on it.
const CONSTANT_SOURCE_COMMIT = '0'.repeat(40);
const DROPPED_FILES = new Set(['plugin.json', 'provenance.json', 'fingerprints.json']);

function readJson(root, relative) {
  return JSON.parse(fs.readFileSync(path.join(root, relative), 'utf8'));
}

function keepOutput(destination) {
  return !DROPPED_FILES.has(destination) && !destination.startsWith('skills/');
}

// Pure: returns Map<relPath, { content, mode }> sorted by path. The compiler
// only uses outDir to prove ownership, so it points at a path that is never created.
function buildAgyForm({ root = ROOT, version } = {}) {
  const packageVersion = version || readJson(root, 'package.json').version;
  const projection = compileAgyPluginPackage({
    root,
    inventory: readJson(root, 'manifests/distribution-inventory.json'),
    outDir: path.join(fs.realpathSync(os.tmpdir()), 'dhpk-agy-form-never-created'),
    version: packageVersion,
    sourceVersion: packageVersion,
    sourceCommit: CONSTANT_SOURCE_COMMIT,
  });
  const files = new Map();
  for (const output of projection.adapter.render().outputs) {
    if (!keepOutput(output.destination)) continue;
    files.set(output.destination, { content: Buffer.from(output.content), mode: output.mode });
  }
  return new Map([...files.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
}

module.exports = { CONSTANT_SOURCE_COMMIT, buildAgyForm };
