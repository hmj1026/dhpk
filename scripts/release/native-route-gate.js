#!/usr/bin/env node
'use strict';

// native-route-gate.js [--file PATH]
//
// Fails a release unless manifests/native-route-evidence.json holds PASS for
// each Host of scripts/lib/native-hosts.js, dated at most 30 days ago. The file
// is data: only those results and dates are compared, and no text of it (a
// parse error quotes it) is ever printed.

const fs = require('node:fs');
const path = require('node:path');
const { HOST_IDS } = require('../lib/native-hosts');

const DEFAULT_FILE = path.resolve(__dirname, '..', '..', 'manifests', 'native-route-evidence.json');

const MAX_AGE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// Whole days from a YYYY-MM-DD date to the UTC date of `now`; NaN for anything else.
function ageInDays(date, now) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
  const time = Date.parse(`${date}T00:00:00Z`);
  // The round trip refuses a day that the month does not have.
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== date) return NaN;
  return Math.floor(now.getTime() / DAY_MS) - time / DAY_MS;
}

function parseArgs(argv) {
  if (argv.length === 0) return { file: DEFAULT_FILE };
  if (argv.length === 2 && argv[0] === '--file' && argv[1]) return { file: path.resolve(argv[1]) };
  return null;
}

function failures(file, now) {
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
  return HOST_IDS.flatMap((host) => {
    if (!Object.hasOwn(hosts, host)) return [`${host}: no record`];
    if (!hosts[host] || hosts[host].result !== 'PASS') return [`${host}: the result is not PASS`];
    const age = ageInDays(hosts[host].date, now);
    // One day ahead allows a probe in a time zone ahead of UTC.
    if (Number.isNaN(age) || age < -1) return [`${host}: no valid date`];
    if (age > MAX_AGE_DAYS) {
      return [`${host}: the evidence is more than ${MAX_AGE_DAYS} days old; `
        + `run node scripts/maintainer/native-route-probe.js --host ${host} --write`];
    }
    return [];
  });
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (!args) {
    process.stderr.write('usage: node scripts/release/native-route-gate.js [--file PATH]\n');
    return 2;
  }
  const found = failures(args.file, new Date());
  for (const failure of found) process.stderr.write(`native-route-gate: FAIL ${failure}\n`);
  if (found.length > 0) return 1;
  process.stdout.write(`native-route-gate: PASS ${HOST_IDS.join(', ')}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { failures, main };
