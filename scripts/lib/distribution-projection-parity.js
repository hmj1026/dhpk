'use strict';

// Compiler-bound projection parity.  This module observes declared plans and
// artifacts only; it never selects entries, reads budgets, or scans a package
// directory.

const {
  canonicalMetadata,
  fingerprint,
} = require('./distribution-projection-contract');

function value(value) {
  if (Buffer.isBuffer(value)) return { type: 'buffer', sha256: fingerprint(value.toString('base64')) };
  return value;
}

function normalized(valueToNormalize) {
  if (Array.isArray(valueToNormalize)) return valueToNormalize.map(normalized);
  if (valueToNormalize && typeof valueToNormalize === 'object') {
    const output = Object.create(null);
    for (const key of Object.keys(valueToNormalize).sort()) output[key] = normalized(valueToNormalize[key]);
    return output;
  }
  return value(valueToNormalize);
}

function entryId(entry, index) {
  if (!entry || typeof entry !== 'object') return `<entry-${index}>`;
  return entry.stableId || entry.id || entry.name || `<entry-${index}>`;
}

function asEntries(valueToRead) {
  if (Array.isArray(valueToRead)) return valueToRead;
  if (!valueToRead || typeof valueToRead !== 'object') return [];
  return Object.entries(valueToRead).map(([id, entry]) => ({
    ...(entry && typeof entry === 'object' ? entry : {}),
    stableId: entry && typeof entry === 'object' && (entry.stableId || entry.id) || id,
  }));
}

function compareField(mismatches, diagnostics, stableId, field, expectedValue, actualValue, surface) {
  if (expectedValue === actualValue) return;
  if (canonicalMetadata(normalized(expectedValue)) === canonicalMetadata(normalized(actualValue))) return;
  mismatches.push({ stableId, surface, type: 'field', field, expected: expectedValue, actual: actualValue });
  diagnostics.push(`stable id '${stableId}' on surface '${surface}' field drift '${field}'`);
}

function compareEntries({ expectedEntries, actualEntries, surface, mismatches, diagnostics, fields }) {
  const expectedMap = new Map();
  const actualMap = new Map();
  for (const [index, entry] of asEntries(expectedEntries).entries()) {
    const stableId = entryId(entry, index);
    if (expectedMap.has(stableId)) {
      mismatches.push({ stableId, surface, type: 'duplicate', side: 'expected', expected: entry });
      diagnostics.push(`stable id '${stableId}' on surface '${surface}' is duplicated in expected projection`);
    } else expectedMap.set(stableId, entry);
  }
  for (const [index, entry] of asEntries(actualEntries).entries()) {
    const stableId = entryId(entry, index);
    if (actualMap.has(stableId)) {
      mismatches.push({ stableId, surface, type: 'duplicate', side: 'actual', actual: entry });
      diagnostics.push(`stable id '${stableId}' on surface '${surface}' is duplicated in actual projection`);
    } else actualMap.set(stableId, entry);
  }
  const ids = [...new Set([...expectedMap.keys(), ...actualMap.keys()])].sort();
  for (const stableId of ids) {
    const expectedEntry = expectedMap.get(stableId);
    const actualEntry = actualMap.get(stableId);
    if (!expectedEntry) {
      mismatches.push({ stableId, surface, type: 'extra', expected: undefined, actual: actualEntry });
      diagnostics.push(`stable id '${stableId}' on surface '${surface}' is extra in actual projection`);
      continue;
    }
    if (!actualEntry) {
      mismatches.push({ stableId, surface, type: 'missing', expected: expectedEntry, actual: undefined });
      diagnostics.push(`stable id '${stableId}' on surface '${surface}' is missing from actual projection`);
      continue;
    }
    for (const field of fields) {
      compareField(mismatches, diagnostics, stableId, field, expectedEntry[field], actualEntry[field], surface);
    }
  }
}

function compareRoutingProjections({ expected, actual, includeBudget = false } = {}) {
  const diagnostics = [];
  const mismatches = [];
  const expectedSurface = expected && typeof expected.surface === 'string' ? expected.surface : '<missing>';
  const actualSurface = actual && typeof actual.surface === 'string' ? actual.surface : '<missing>';
  const surface = expectedSurface === actualSurface ? expectedSurface : `${expectedSurface} vs ${actualSurface}`;
  if (!expected || typeof expected !== 'object' || !actual || typeof actual !== 'object') {
    diagnostics.push(`projection surface '${surface}' is missing or not an object`);
    return { ok: false, diagnostics, mismatches: [{ stableId: '<projection>', surface, type: 'invalid', expected, actual }] };
  }
  compareField(mismatches, diagnostics, '<projection>', 'schema', expected.schema, actual.schema, surface);
  compareField(mismatches, diagnostics, '<projection>', 'surface', expected.surface, actual.surface, surface);
  if (!Array.isArray(expected.entries)) {
    mismatches.push({ stableId: '<projection>', surface, type: 'invalid', field: 'entries', expected: expected.entries, actual: undefined });
    diagnostics.push(`projection surface '${surface}' expected projection must contain an entries array`);
  }
  if (!Array.isArray(actual.entries)) {
    mismatches.push({ stableId: '<projection>', surface, type: 'invalid', field: 'entries', expected: undefined, actual: actual.entries });
    diagnostics.push(`projection surface '${surface}' actual projection must contain an entries array`);
  }
  const fields = [
    'name', 'familyId', 'routerId', 'selector', 'target', 'invocationClass', 'surfaces',
    'sourceFingerprint',
    ...(includeBudget ? ['words', 'tokens', 'wordBudget', 'tokenBudget'] : []),
  ];
  compareEntries({
    expectedEntries: expected.entries,
    actualEntries: actual.entries,
    surface,
    mismatches,
    diagnostics,
    fields,
  });
  return { ok: mismatches.length === 0, diagnostics, mismatches };
}

module.exports = {
  compareRoutingProjections,
};
