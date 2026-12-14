#!/usr/bin/env node
'use strict';

// PACKAGE release gate validates the generated platform packages and Portable
// Core release artifact — layout, structural integrity, version parity, and
// deterministic generation. It composes these checks into one release stage.
//
// Claude's marketplace source is the tracked generated package under
// dist/claude-marketplace/package. The authoring checkout remains
// separate so project-level CLAUDE.md instructions never enter the consumer
// cache. The package generator check below prevents the tracked projection
// from drifting from canonical Claude sources.
// Real-CLI install/cache-discovery proof is a CONSUMER-gate concern
// (scripts/release/consumer-gate.js), not this one.
//
// Prints the stage as JSON on stdout; exit code mirrors the verdict.
//
// Usage: node scripts/release/package-gate.js --version X.Y.Z [--repo-root <path>]

const fs = require('fs');
const path = require('path');
const { runSteps } = require('../lib/gate-runner');
const { exportPortableCore } = require('../lib/portable-core-export');

const DEFAULT_ROOT = path.join(__dirname, '..', '..');

function parseArgs(argv) {
  const args = { root: DEFAULT_ROOT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--version') args.version = argv[++i];
    else if (arg === '--repo-root') args.root = argv[++i];
    // Test-only override; see source-gate.js for the same pattern.
    else if (arg === '--steps-file') args.stepsFile = argv[++i];
    else {
      console.error(`package-gate: unknown argument '${arg}'`);
      process.exit(2);
    }
  }
  return args;
}

// Outside CI the staged-package-version step validates a bytecode-free export
// of dist/plugin, because a running session's hooks cache bytecode in the live
// directory (ADR 0047). CI validates the real directory, so a release artifact
// that contains bytecode still fails. An export failure throws and fails the gate.
function stagedPackageVersionArgs(root, version, env) {
  const args = [path.join(root, 'scripts/ci/verify-staged-package-version.js'), '--version', version];
  if (env.CI) return args;
  const exported = exportPortableCore({ source: path.join(root, 'dist', 'plugin') });
  return [...args, '--package-dir', exported];
}

function defaultSteps(root, version, env = process.env) {
  return [
    { name: 'skill-resource-copies', cmd: 'node', args: [path.join(root, 'scripts/ci/sync-skill-resources.js'), '--check'] },
    { name: 'claude-package-layout', cmd: 'node', args: [path.join(root, 'scripts/ci/validate-plugin.js'), '--strict'] },
    { name: 'claude-marketplace-package-deterministic-generation', cmd: 'node', args: [path.join(root, 'scripts/ci/gen-claude-marketplace-package.js'), '--check'] },
    { name: 'claude-distribution-layout', cmd: 'node', args: [path.join(root, 'scripts/ci/validate-distribution.js'), '--strict'] },
    { name: 'staged-package-version', cmd: 'node', args: stagedPackageVersionArgs(root, version, env) },
    { name: 'portable-core-deterministic-generation', cmd: 'node', args: [path.join(root, 'scripts/build/build.js'), '--check'] },
    { name: 'cursor-sync-layout', cmd: 'node', args: [path.join(root, 'scripts/ci/validate-cursor-sync.js')] },
    { name: 'projected-platform-deterministic-generation', cmd: 'node', args: [path.join(root, 'scripts/ci/verify-platform-packages.js')] },
  ];
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.stepsFile && !args.version) {
    console.error('usage: package-gate.js --version X.Y.Z [--repo-root <path>]');
    process.exit(2);
  }

  const steps = args.stepsFile
    ? JSON.parse(fs.readFileSync(args.stepsFile, 'utf8'))
    : defaultSteps(args.root, args.version);

  const stage = runSteps(steps, { environment: process.env.CI ? 'ci' : 'local', cwd: args.root });
  console.log(JSON.stringify(stage, null, 2));
  process.exit(stage.verdict === 'PASS' ? 0 : 1);
}

if (require.main === module) main();

module.exports = { defaultSteps };
