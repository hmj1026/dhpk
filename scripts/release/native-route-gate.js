#!/usr/bin/env node
'use strict';

// native-route-gate.js [--file PATH]
//
// Fails a release unless manifests/native-route-evidence.json holds PASS for
// codex, cursor and agy. The file is data: only those three results are
// compared, and no text of it (a parse error quotes it) is ever printed.

const fs = require('node:fs');
const path = require('node:path');

const HOSTS = Object.freeze(['codex', 'cursor', 'agy']);
const DEFAULT_FILE = path.resolve(__dirname, '..', '..', 'manifests', 'native-route-evidence.json');

function parseArgs(argv) {
  if (argv.length === 0) return { file: DEFAULT_FILE };
  if (argv.length === 2 && argv[0] === '--file' && argv[1]) return { file: path.resolve(argv[1]) };
  return null;
}

function failures(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return ['the evidence file cannot be read'];
  }
  let evidence;
  try {
    evidence = JSON.parse(text);
  } catch {
    return ['the evidence file is not valid JSON'];
  }
  const hosts = evidence && evidence.hosts;
  if (!hosts || typeof hosts !== 'object') return ['the evidence file has no Host records'];
  return HOSTS.flatMap((host) => {
    if (!Object.hasOwn(hosts, host)) return [`${host}: no record`];
    if (!hosts[host] || hosts[host].result !== 'PASS') return [`${host}: the result is not PASS`];
    return [];
  });
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (!args) {
    process.stderr.write('usage: node scripts/release/native-route-gate.js [--file PATH]\n');
    return 2;
  }
  const found = failures(args.file);
  for (const failure of found) process.stderr.write(`native-route-gate: FAIL ${failure}\n`);
  if (found.length > 0) return 1;
  process.stdout.write(`native-route-gate: PASS ${HOSTS.join(', ')}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { HOSTS, main };
