#!/usr/bin/env node
'use strict';

// PACKAGE-gate version parity validates the version recorded in the tracked
// Portable Core package at dist/plugin/ — the artifact a Codex consumer
// installs — rather than a disposable temp candidate
// materialized fresh at whatever version is passed on the command line
// (which would trivially "pass" regardless of what the tracked tree actually
// contains). Name kept for minimal call-site churn (scripts/release/package-gate.js);
// behavior now targets the tracked artifact, not a staged/materialized one.
// Complements scripts/lib/release-parity.js, which covers the repo-tree
// manifests only.
//
// Usage: node scripts/ci/verify-staged-package-version.js --version X.Y.Z [--repo-root <path>] [--package-dir <path>]
// --package-dir replaces the default <repo-root>/dist/plugin, for example with a
// bytecode-free export of it.

const fs = require('fs');
const path = require('path');
const { SEMVER_PATTERN } = require('../lib/release-parity');
const { validatePortableCoreProvenance } = require('../build/check-package');

const DEFAULT_ROOT = path.join(__dirname, '..', '..');

function parseArgs(argv) {
  const args = { root: DEFAULT_ROOT };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--version') args.version = argv[++i];
    else if (argv[i].startsWith('--version=')) args.version = argv[i].slice('--version='.length);
    else if (argv[i] === '--repo-root') args.root = argv[++i];
    else if (argv[i].startsWith('--repo-root=')) args.root = argv[i].slice('--repo-root='.length);
    else if (argv[i] === '--package-dir') args.packageDir = argv[++i];
    else if (argv[i].startsWith('--package-dir=')) args.packageDir = argv[i].slice('--package-dir='.length);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.version || !SEMVER_PATTERN.test(args.version)) {
  console.error(`verify-staged-package-version: version '${args.version}' is not valid semver (X.Y.Z)`);
  process.exit(2);
}

const pkgDir = args.packageDir || path.join(args.root, 'dist', 'plugin');
const manifestPath = path.join(pkgDir, '.codex-plugin', 'plugin.json');
const provenancePath = path.join(pkgDir, 'provenance.json');

if (!fs.existsSync(manifestPath)) {
  console.error(`verify-staged-package-version: tracked Portable Core manifest not found at ${manifestPath}`);
  process.exit(1);
}
if (!fs.existsSync(provenancePath)) {
  console.error(`verify-staged-package-version: tracked Portable Core provenance.json not found at ${provenancePath}`);
  process.exit(1);
}

const validation = validatePortableCoreProvenance(pkgDir, args.version);
if (!validation.ok) {
  for (const error of validation.errors) console.error(`verify-staged-package-version: ${error}`);
  process.exit(1);
}
const provenance = validation.provenance;

const errors = [];
if (provenance.sourceVersion !== args.version) {
  errors.push(`tracked Portable Core provenance sourceVersion '${provenance.sourceVersion}' does not match target '${args.version}'`);
}

if (errors.length > 0) {
  for (const e of errors) console.error(`verify-staged-package-version: ${e}`);
  process.exit(1);
}
console.log(`verify-staged-package-version: PASS (tracked Portable Core package version ${provenance.sourceVersion})`);
