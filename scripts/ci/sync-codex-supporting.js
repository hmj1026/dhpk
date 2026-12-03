#!/usr/bin/env node
'use strict';

// Materialize the direct (byte-identical) Codex supporting copies declared in
// manifests/distribution-inventory.json `supporting_assets`. An entry with a
// `canonical_source` is a transformed projection and is not touched here.
// Run through `npm run gen:fixpoint`; never edit codex/supporting/ by hand.
//   node scripts/ci/sync-codex-supporting.js (--check|--write) [--root <repository>]

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ROOT = path.join(__dirname, '..', '..');
const FIX = 'run `npm run gen:fixpoint` (edit the canonical source, never the codex/supporting copy)';

function projectionRel(entry) {
  if (entry.destination === 'config.toml.example') return path.join('codex', 'config.toml.example');
  return path.join('codex', 'supporting', entry.destination.replace(/^dhpk\//, ''));
}

function directEntries(root) {
  const inventory = JSON.parse(fs.readFileSync(path.join(root, 'manifests', 'distribution-inventory.json'), 'utf8'));
  return (inventory.supporting_assets || []).filter((entry) => !entry.canonical_source);
}

function staleCopies(root) {
  return directEntries(root)
    .map((entry) => ({ source: entry.source, target: projectionRel(entry) }))
    .filter(({ source, target }) => path.normalize(source) !== target)
    .filter(({ source, target }) => {
      const want = fs.readFileSync(path.join(root, source));
      const targetPath = path.join(root, target);
      return !fs.existsSync(targetPath) || !want.equals(fs.readFileSync(targetPath));
    });
}

function parseArgs(argv) {
  const mode = argv.find((a) => a === '--check' || a === '--write');
  if (!mode) throw new Error('exactly one of --check or --write is required');
  const rootIndex = argv.indexOf('--root');
  const root = rootIndex === -1 ? DEFAULT_ROOT : path.resolve(argv[rootIndex + 1] || '');
  return { mode: mode.slice(2), root };
}

function main(argv) {
  const { mode, root } = parseArgs(argv);
  const stale = staleCopies(root);
  if (mode === 'write') {
    for (const { source, target } of stale) {
      fs.mkdirSync(path.dirname(path.join(root, target)), { recursive: true });
      fs.copyFileSync(path.join(root, source), path.join(root, target));
      console.log(`CHANGE [sync-codex-supporting]: ${target} <- ${source}`);
    }
    return 0;
  }
  for (const { source, target } of stale) {
    console.error(`DRIFT [sync-codex-supporting]: ${target} differs from ${source}; ${FIX}`);
  }
  return stale.length === 0 ? 0 : 1;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { staleCopies, projectionRel };
