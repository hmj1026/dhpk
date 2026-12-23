#!/usr/bin/env node
'use strict';

// Writes the payload of the dhpk-setup skill from codex/agents/ and the dhpk/
// supporting assets of the inventory. Run through `npm run gen:fixpoint`.
//   node scripts/ci/gen-codex-agents-payload.js [--write|--check] [--root <repository>]

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ROOT = path.join(__dirname, '..', '..');
const OUTPUT = 'skills/dhpk-setup/data/codex-agents.json';

function read(root, relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}

// The installer escapes the Codex directory for TOML basic strings only.
function readAgent(root, name) {
  const text = read(root, path.join('codex', 'agents', name));
  if (/'''|^\s*\w+\s*=\s*'/m.test(text)) throw new Error(`codex/agents/${name} uses a TOML literal string; use a basic string`);
  return text;
}

// `version` lets a release render the target version before package.json has it.
function renderPayload(root, version) {
  const inventory = JSON.parse(read(root, path.join('manifests', 'distribution-inventory.json')));
  const files = fs.readdirSync(path.join(root, 'codex', 'agents'))
    .filter((name) => name.endsWith('.toml'))
    .map((name) => [`agents/${name}`, readAgent(root, name)]);
  for (const asset of inventory.supporting_assets || []) {
    if (asset.destination.startsWith('dhpk/')) files.push([asset.destination, read(root, asset.source)]);
  }
  files.sort(([left], [right]) => (left < right ? -1 : 1));
  const document = {
    schema: 'dhpk.codex-agents-payload.v1',
    version: version || JSON.parse(read(root, 'package.json')).version,
    files: Object.fromEntries(files),
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

function main(argv) {
  const rootIndex = argv.indexOf('--root');
  const root = rootIndex === -1 ? DEFAULT_ROOT : path.resolve(argv[rootIndex + 1] || '');
  const output = path.join(root, OUTPUT);
  const wanted = renderPayload(root);
  const current = fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : null;
  if (current === wanted) return 0;
  if (argv.includes('--check')) {
    console.error(`DRIFT [codex-agents-payload]: ${OUTPUT} is stale; run \`npm run gen:fixpoint\``);
    return 1;
  }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, wanted);
  console.log(`CHANGE [codex-agents-payload]: ${OUTPUT}`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { OUTPUT, renderPayload };
