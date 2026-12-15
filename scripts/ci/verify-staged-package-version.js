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
// Usage: node scripts/ci/verify-staged-package-version.js --version X.Y.Z [--repo-root <path>] [--bytecode-free-export]
// --bytecode-free-export validates a bytecode-free export of <repo-root>/dist/plugin
// instead of the live directory (ADR 0047). It has no effect when that directory
// does not exist. An export failure exits non-zero.

const fs = require('fs');
const path = require('path');
const { exportPortableCore } = require('../lib/portable-core-export');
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
    else if (argv[i] === '--bytecode-free-export') args.bytecodeFreeExport = true;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.version || !SEMVER_PATTERN.test(args.version)) {
  console.error(`verify-staged-package-version: version '${args.version}' is not valid semver (X.Y.Z)`);
  process.exit(2);
}

function resolvePackageDir() {
  const liveDir = path.join(args.root, 'dist', 'plugin');
  if (!args.bytecodeFreeExport || !fs.existsSync(liveDir)) return liveDir;
  try {
    return exportPortableCore({ source: liveDir });
  } catch (error) {
    console.error(`verify-staged-package-version: cannot export ${liveDir}: ${error.message}`);
    process.exit(1);
  }
}

const pkgDir = resolvePackageDir();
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
