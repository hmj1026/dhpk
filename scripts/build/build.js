#!/usr/bin/env node
'use strict';

// One-pass build of the single multi-Host core package, dist/plugin/, and its
// dependent dist/stacks/ (spec: portable-core-package). Each module under scripts/build/ is a pure function
// returning Map<relPath, { content, mode }>; this file merges them and is the
// only writer, through ProjectionArtifactStore.
//
//   npm run build               write dist/plugin/
//   npm run build -- --check    exit 1 and list files on drift

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createDistributionPlan } = require('../lib/distribution-projection-contract');
const { ProjectionArtifactStore } = require('../lib/projection-artifact-store');
const { isTransientEntry } = require('../ci/gen-claude-marketplace-package');
const { buildCoreSkills } = require('./core-skills');
const { buildManifests } = require('./manifests');
const { buildAgyForm } = require('./agy-form');
const { buildClaudeExtension } = require('./claude-extension');
const { buildCursorExtension } = require('./cursor-extension');
const { buildStacks } = require('./stacks');
const { checkPackage, checkStacksPackage } = require('./check-package');

const ROOT = path.join(__dirname, '..', '..');
const DEFAULT_OUTPUT = path.join(ROOT, 'dist', 'plugin');
const DEFAULT_STACKS_OUTPUT = path.join(ROOT, 'dist', 'stacks');
const PLUGIN_TREE = Object.freeze({ surface: 'portable-core-package', schema: 'dhpk.portable-core-package.v1', label: 'portable core package' });
const STACKS_TREE = Object.freeze({ surface: 'portable-core-stacks', schema: 'dhpk.portable-core-stacks.v1', label: 'portable core stacks package' });
const PROVENANCE_SCHEMA = PLUGIN_TREE.schema;
const PROVENANCE_PATH = 'provenance.json';

function readJson(root, ...segments) {
  return JSON.parse(fs.readFileSync(path.join(root, ...segments), 'utf8'));
}

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function assertPackage(checked) {
  if (!checked.ok) {
    throw new Error(`package check failed: ${checked.violations.map((entry) => entry.message).join('; ')}`);
  }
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

// The receipt records the schema, optional source version, and file digests.
function provenanceFile(files, schema, sourceVersion) {
  const document = {
    schema,
    ...(sourceVersion === undefined ? {} : { sourceVersion }),
    files: [...files.keys()].sort().map((relative) => ({ path: relative, sha256: sha256(files.get(relative).content) })),
  };
  return { content: Buffer.from(`${JSON.stringify(document, null, 2)}\n`), mode: 0o644 };
}

function buildPackageFiles({ root = ROOT, version = readJson(root, 'package.json').version } = {}) {
  const inventory = readJson(root, 'manifests', 'distribution-inventory.json');
  const skills = buildCoreSkills({ root });
  const files = mergeFiles(
    skills,
    buildManifests({ root, skills, version }),
    buildAgyForm({ root, version }),
    buildClaudeExtension({ root, version }),
    buildCursorExtension({ root, inventory, version }),
  );
  assertPackage(checkPackage(files));
  files.set(PROVENANCE_PATH, provenanceFile(files, PLUGIN_TREE.schema, version));
  return sortedByPath(files);
}

function buildStacksFiles({ root = ROOT, version = readJson(root, 'package.json').version } = {}) {
  const files = mergeFiles(buildStacks({ root, version }));
  assertPackage(checkStacksPackage(files));
  files.set(PROVENANCE_PATH, provenanceFile(files, STACKS_TREE.schema));
  return sortedByPath(files);
}

function ownershipVerifier(tree) {
  return (existingRoot) => {
    if (fs.readdirSync(existingRoot).length === 0) return { ok: true };
    let recorded = null;
    try { recorded = JSON.parse(fs.readFileSync(path.join(existingRoot, PROVENANCE_PATH), 'utf8')); } catch { /* reported below */ }
    return recorded && recorded.schema === tree.schema
      ? { ok: true }
      : { ok: false, code: 'FOREIGN_OWNER', message: `existing tree is not a generated ${tree.label}` };
  };
}

function planFiles(files, tree) {
  const planned = createDistributionPlan({
    surface: tree.surface,
    entries: [...files].map(([relative, file]) => ({
      stableId: relative, source: relative, destination: relative,
      mode: file.mode, owner: tree.surface,
    })),
  });
  if (!planned.ok) throw new Error(planned.error.message);
  return planned.value;
}

function publishTree({ root, out, files, tree }) {
  const publishRoot = path.resolve(out);
  const store = new ProjectionArtifactStore({
    root: path.dirname(publishRoot), sourceRoot: fs.realpathSync(root), publishRoot,
    ownership: { verify: ownershipVerifier(tree) },
  });
  const session = store.begin(planFiles(files, tree));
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

function publish({ root = ROOT, out = DEFAULT_OUTPUT, files = buildPackageFiles({ root }) } = {}) {
  return publishTree({ root, out, files, tree: PLUGIN_TREE });
}

function publishStacks({ root = ROOT, out = DEFAULT_STACKS_OUTPUT, files = buildStacksFiles({ root }) } = {}) {
  return publishTree({ root, out, files, tree: STACKS_TREE });
}

function publishAll({ root = ROOT, out = DEFAULT_OUTPUT, stacksOut = DEFAULT_STACKS_OUTPUT } = {}) {
  publish({ root, out });
  publishStacks({ root, out: stacksOut });
}

function listDirectory(directory) {
  const found = new Map();
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return found;
  if (stat.isSymbolicLink()) throw new Error(`package root is a symlink: ${directory}`);
  const walk = (current, relative, ignored) => {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    if (!ignored && relative && entries.length === 0) found.set(relative, null);
    for (const entry of entries) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`package contains a symlink: ${child}`);
      const skip = ignored || isTransientEntry(entry.name, entry);
      if (entry.isDirectory()) walk(absolute, child, skip);
      else if (!skip) {
        if (!entry.isFile()) throw new Error(`package contains an unsupported entry: ${child}`);
        found.set(child, sha256(fs.readFileSync(absolute)));
      }
    }
  };
  walk(directory, '', false);
  return found;
}

function driftedFiles(expectedRoot, actualRoot) {
  const expected = expectedRoot instanceof Map
    ? new Map([...expectedRoot].map(([relative, file]) => [relative, sha256(file.content)]))
    : listDirectory(expectedRoot);
  const actual = listDirectory(actualRoot);
  const drift = [];
  for (const [relative, digest] of expected) {
    if (!actual.has(relative)) drift.push(`missing: ${relative}`);
    else if (actual.get(relative) !== digest) drift.push(`changed: ${relative}`);
  }
  const parents = new Set();
  for (const relative of expected.keys()) {
    let parent = path.posix.dirname(relative);
    while (parent !== '.' && !parents.has(parent)) {
      parents.add(parent);
      parent = path.posix.dirname(parent);
    }
  }
  for (const [relative, digest] of actual) {
    if (digest === null && parents.has(relative)) continue;
    if (!expected.has(relative)) drift.push(`extra: ${relative}`);
  }
  return drift.sort();
}

function check({ root = ROOT, out = DEFAULT_OUTPUT, stacksOut = path.join(path.dirname(path.resolve(out)), 'stacks') } = {}) {
  const drift = driftedFiles(buildPackageFiles({ root }), path.resolve(out));
  const stacksDrift = driftedFiles(buildStacksFiles({ root }), path.resolve(stacksOut));
  return { ok: drift.length === 0 && stacksDrift.length === 0, drift, stacksDrift };
}

const HELP = [
  'usage: node scripts/build/build.js [--check]',
  '- Formal build and generation need a clean checkout at the exact release commit (git status --porcelain=v1 --untracked-files=all prints nothing).',
  '- A dirty tree produces preview output marked publicationMode: preview and releaseEligible: false; formal validation and release gates reject it.',
  '- --check verifies generated outputs. Release flow: RELEASE.md.',
  '',
].join('\n');

function main(argv = process.argv.slice(2), { check: runCheck = check, error: logError = console.error } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  const unknown = argv.filter((arg) => arg !== '--check');
  if (unknown.length > 0) {
    console.error(`FAIL [build]: unknown argument '${unknown[0]}'\nusage: node scripts/build/build.js [--check]`);
    return 2;
  }
  try {
    if (argv.includes('--check')) {
      const result = runCheck();
      if (result.ok) { console.log('PASS [build]: dist/plugin and dist/stacks are up to date'); return 0; }
      logError('FAIL [build]: dist/plugin or dist/stacks is out of date; run npm run gen:fixpoint (or npm run build). After merging develop, resolve dist/ conflicts with `git checkout --theirs -- dist` (develop\'s side), then run npm run gen:fixpoint. Drifted files:');
      for (const line of result.drift) logError(`  plugin ${line}`);
      for (const line of result.stacksDrift) logError(`  stacks ${line}`);
      return 1;
    }
    publishAll();
    console.log('built dist/plugin and dist/stacks');
    return 0;
  } catch (error) {
    console.error(`FAIL [build]: ${error.message}`);
    return 1;
  }
}

if (require.main === module) process.exit(main());

module.exports = {
  DEFAULT_OUTPUT, DEFAULT_STACKS_OUTPUT, PROVENANCE_SCHEMA, buildPackageFiles, buildStacksFiles,
  check, driftedFiles, main, mergeFiles, publish, publishAll, publishStacks,
};
