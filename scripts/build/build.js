#!/usr/bin/env node
'use strict';

// One-pass build of the single multi-Host core package, dist/plugin/ (spec:
// portable-core-package). Each module under scripts/build/ is a pure function
// returning Map<relPath, { content, mode }>; this file merges them and is the
// only writer, through ProjectionArtifactStore.
//
//   npm run build               write dist/plugin/
//   npm run build -- --check    rebuild into a temp dir; exit 1 and list files on drift

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDistributionPlan } = require('../lib/distribution-projection-contract');
const { ProjectionArtifactStore } = require('../lib/projection-artifact-store');
const { fingerprint } = require('../ci/gen-claude-marketplace-package');
const { buildCoreSkills } = require('./core-skills');
const { buildManifests } = require('./manifests');
const { buildAgyForm } = require('./agy-form');
const { checkPackage } = require('./check-package');

const ROOT = path.join(__dirname, '..', '..');
const DEFAULT_OUTPUT = path.join(ROOT, 'dist', 'plugin');
const SURFACE = 'portable-core-package';
const PROVENANCE_SCHEMA = 'dhpk.portable-core-package.v1';
const PROVENANCE_PATH = 'provenance.json';

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function sortedByPath(files) {
  return new Map([...files.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
}

// Fails on a path produced by two modules so one module cannot shadow another.
function mergeFiles(...maps) {
  const merged = new Map();
  for (const map of maps) {
    for (const [relative, file] of map) {
      if (merged.has(relative)) throw new Error(`two build modules emit ${relative}`);
      merged.set(relative, file);
    }
  }
  return merged;
}

// The receipt holds constant values only: schema and the digest of every other file.
function provenanceFile(files) {
  const document = {
    schema: PROVENANCE_SCHEMA,
    files: [...files.keys()].sort().map((relative) => ({ path: relative, sha256: sha256(files.get(relative).content) })),
  };
  return { content: Buffer.from(`${JSON.stringify(document, null, 2)}\n`), mode: 0o644 };
}

function buildPackageFiles({ root = ROOT } = {}) {
  const skills = buildCoreSkills({ root });
  const files = mergeFiles(skills, buildManifests({ root, skills }), buildAgyForm({ root }));
  const checked = checkPackage(files);
  if (!checked.ok) {
    throw new Error(`package check failed: ${checked.violations.map((entry) => entry.message).join('; ')}`);
  }
  files.set(PROVENANCE_PATH, provenanceFile(files));
  return sortedByPath(files);
}

function verifyOwnership(existingRoot) {
  if (fs.readdirSync(existingRoot).length === 0) return { ok: true };
  let recorded = null;
  try { recorded = JSON.parse(fs.readFileSync(path.join(existingRoot, PROVENANCE_PATH), 'utf8')); } catch { /* reported below */ }
  return recorded && recorded.schema === PROVENANCE_SCHEMA
    ? { ok: true }
    : { ok: false, code: 'FOREIGN_OWNER', message: 'existing tree is not a generated portable core package' };
}

function planFiles(files) {
  const planned = createDistributionPlan({
    surface: SURFACE,
    entries: [...files].map(([relative, file]) => ({
      stableId: relative, source: relative, destination: relative,
      mode: file.mode, owner: SURFACE,
    })),
  });
  if (!planned.ok) throw new Error(planned.error.message);
  return planned.value;
}

function publish({ root = ROOT, out = DEFAULT_OUTPUT, files = buildPackageFiles({ root }) } = {}) {
  const publishRoot = path.resolve(out);
  const store = new ProjectionArtifactStore({
    root: path.dirname(publishRoot), sourceRoot: fs.realpathSync(root), publishRoot,
    ownership: { verify: verifyOwnership },
  });
  const session = store.begin(planFiles(files));
  try {
    for (const [relative, file] of files) {
      session.write({ stableId: relative, destination: relative, content: file.content, mode: file.mode });
    }
    return session.publish();
  } catch (error) {
    session.abort();
    throw error;
  }
}

function listDirectory(directory) {
  const found = new Map();
  const walk = (current, relative) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(current, entry.name), child);
      else found.set(child, sha256(fs.readFileSync(path.join(current, entry.name))));
    }
  };
  walk(directory, '');
  return found;
}

function driftedFiles(expectedRoot, actualRoot) {
  const expected = listDirectory(expectedRoot);
  const actual = fs.existsSync(actualRoot) ? listDirectory(actualRoot) : new Map();
  const drift = [];
  for (const [relative, digest] of expected) {
    if (!actual.has(relative)) drift.push(`missing: ${relative}`);
    else if (actual.get(relative) !== digest) drift.push(`changed: ${relative}`);
  }
  for (const relative of actual.keys()) if (!expected.has(relative)) drift.push(`extra: ${relative}`);
  return drift.sort();
}

function check({ root = ROOT, out = DEFAULT_OUTPUT } = {}) {
  const actualRoot = path.resolve(out);
  const temporary = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-portable-core-check-'));
  try {
    const expectedRoot = path.join(temporary, 'plugin');
    publish({ root, out: expectedRoot });
    if (fs.existsSync(actualRoot) && fingerprint(expectedRoot) === fingerprint(actualRoot)) return { ok: true, drift: [] };
    return { ok: false, drift: driftedFiles(expectedRoot, actualRoot) };
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function main(argv = process.argv.slice(2)) {
  const unknown = argv.filter((arg) => arg !== '--check');
  if (unknown.length > 0) {
    console.error(`FAIL [build]: unknown argument '${unknown[0]}'\nusage: node scripts/build/build.js [--check]`);
    return 2;
  }
  try {
    if (argv.includes('--check')) {
      const result = check();
      if (result.ok) { console.log('PASS [build]: dist/plugin is up to date'); return 0; }
      console.error('FAIL [build]: dist/plugin is out of date; run npm run build. Drifted files:');
      for (const line of result.drift) console.error(`  ${line}`);
      return 1;
    }
    publish();
    console.log('built dist/plugin');
    return 0;
  } catch (error) {
    console.error(`FAIL [build]: ${error.message}`);
    return 1;
  }
}

if (require.main === module) process.exit(main());

module.exports = { DEFAULT_OUTPUT, PROVENANCE_SCHEMA, buildPackageFiles, check, driftedFiles, main, publish };
