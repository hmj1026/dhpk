'use strict';

// The record of the native install route check. It holds versions, dates and
// check names only: never a path, an account or client output.

const fs = require('node:fs');
const path = require('node:path');
const { HOST_IDS } = require('../../lib/native-hosts');

const SCHEMA = 'dhpk.native-route-evidence.v1';
const RESULTS = ['PASS', 'FAIL', 'UNAVAILABLE', 'NOT_RUN'];
const EVIDENCE_PATH = path.join('manifests', 'native-route-evidence.json');
const REASON = /^[A-Z][A-Z_]*$/;

function recordProblems(host, record) {
  const problems = [];
  if (!record || !RESULTS.includes(record.result)) return [`${host}: unknown result ${record && record.result}`];
  const checks = Array.isArray(record.checks) ? record.checks : null;
  if (!checks) problems.push(`${host}: checks must be a list`);
  if (record.result !== 'PASS') {
    if (!REASON.test(record.reason || '')) problems.push(`${host}: ${record.result} needs a reason code`);
    return problems;
  }
  for (const field of ['clientVersion', 'date', 'packageVersion']) {
    if (!record[field]) problems.push(`${host}: PASS needs ${field}`);
  }
  if (!checks || !checks.length || checks.some((item) => item.result !== 'PASS')) {
    problems.push(`${host}: PASS needs passing checks`);
  }
  return problems;
}

function validateEvidence(evidence) {
  if (!evidence || evidence.schema !== SCHEMA || !evidence.hosts) return ['unknown evidence schema'];
  const unknown = Object.keys(evidence.hosts).filter((host) => !HOST_IDS.includes(host));
  return [
    ...unknown.map((host) => `unknown Host: ${host}`),
    ...HOST_IDS.flatMap((host) => recordProblems(host, evidence.hosts[host])),
  ];
}

function readEvidence(root) {
  const file = path.join(root, EVIDENCE_PATH);
  if (!fs.existsSync(file)) return { schema: SCHEMA, hosts: {} };
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// A run that could not check anything is no evidence against an earlier PASS.
function writeRecord(root, host, record) {
  const evidence = readEvidence(root);
  const previous = evidence.hosts[host];
  const unchecked = record.result === 'UNAVAILABLE' || record.result === 'NOT_RUN';
  if (unchecked && previous && previous.result === 'PASS') return false;
  const file = path.join(root, EVIDENCE_PATH);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = { schema: SCHEMA, hosts: { ...evidence.hosts, [host]: record } };
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
  return true;
}

module.exports = { readEvidence, validateEvidence, writeRecord };
