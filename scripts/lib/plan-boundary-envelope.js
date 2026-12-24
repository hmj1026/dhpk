'use strict';

// The plan envelope of the AGY installer library and dhpk-install (#1584). A
// plan that stops at a fail-closed boundary still answers on stdout: verdict
// BLOCKED, a stable reasonCode, the detected receipt or journal version, the
// affected paths and structured remediation.

const PLAN_VERDICTS = Object.freeze(['READY', 'CHANGES_PENDING', 'BLOCKED']);
const REMEDIATION_FIELDS = Object.freeze(['kind', 'summary', 'command', 'transitionVersion', 'releasesEntries']);

// A POSIX-shell word for a path or option value in a remediation command.
function shellWord(value) {
  const text = String(value);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
}

function remediation(kind, summary, { command = null, transitionVersion = null, releasesEntries = false } = {}) {
  return { kind, summary, command, transitionVersion, releasesEntries };
}

function uniqueSorted(values) {
  return [...new Set((values || []).filter((value) => typeof value === 'string' && value))].sort();
}

function uniqueRemediation(entries) {
  const seen = new Set();
  const result = [];
  for (const entry of entries || []) {
    const key = JSON.stringify(REMEDIATION_FIELDS.map((field) => entry[field]));
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
  }
  return result;
}

function envelope(verdict, { reasonCode = null, receiptVersion = null, journalVersion = null, affectedPaths = [], remediation: entries = [] } = {}) {
  if (!PLAN_VERDICTS.includes(verdict)) throw new Error(`unsupported plan verdict: ${verdict}`);
  return {
    verdict,
    reasonCode,
    receiptVersion,
    journalVersion,
    affectedPaths: uniqueSorted(affectedPaths),
    remediation: uniqueRemediation(entries),
  };
}

// One fail-closed finding; `message` is the text the installer already prints.
function blocker({ reasonCode, message, receiptVersion = null, journalVersion = null, affectedPaths = [], remediation: entries = [] }) {
  return { reasonCode, message, receiptVersion, journalVersion, affectedPaths: uniqueSorted(affectedPaths), remediation: uniqueRemediation(entries) };
}

// The first finding names the reason; versions come from the first finding
// that detected one; paths and remediation are the union.
function blockedEnvelope(blockers) {
  if (!Array.isArray(blockers) || blockers.length === 0) throw new Error('a blocked envelope needs at least one blocker');
  const first = (field) => {
    const found = blockers.find((item) => item[field] !== null && item[field] !== undefined);
    return found ? found[field] : null;
  };
  return {
    ...envelope('BLOCKED', {
      reasonCode: blockers[0].reasonCode,
      receiptVersion: first('receiptVersion'),
      journalVersion: first('journalVersion'),
      affectedPaths: blockers.flatMap((item) => item.affectedPaths),
      remediation: blockers.flatMap((item) => item.remediation),
    }),
    blockers,
  };
}

function manualRemediation(summary) {
  return [remediation('manual-inspection', summary)];
}

module.exports = {
  PLAN_VERDICTS,
  remediation,
  uniqueRemediation,
  envelope,
  blocker,
  blockedEnvelope,
  manualRemediation,
  shellWord,
};
