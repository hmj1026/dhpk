'use strict';

// OpenSpec remove-legacy-tree-fingerprints task 2.1 (REQ-1, REQ-5). RED until
// the wave that deletes the legacy recipes and tightens the algorithm gates
// lands: the removed names are not exported, and a persisted record without the
// `tree-merkle-v1` marker fails closed with the version-boundary diagnostic.
//
// requireTreeMerkle names the field it is given in the diagnostic.

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const fingerprint = require('../scripts/lib/content-fingerprint');

const REMOVED_NAMES = [
  'fileSetFingerprintCodeUnit',
  'fileSetFingerprintLocale',
  'fileSetFingerprintTerminated',
  'merkleFingerprint',
  'buildMerkleTree',
  'fileSetDigest',
  'LEGACY_FINGERPRINT_ALGORITHM',
];

for (const name of REMOVED_NAMES) {
  test(`${name} is not exported`, () => {
    assert.ok(!Object.hasOwn(fingerprint, name), `${name} must be removed from the module exports`);
  });
}

// buildMerkleTree and fileSetDigest are module-internal today, so the export
// check alone cannot fail for them; scan the source for any definition.
test('the module source defines none of the removed recipes', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'content-fingerprint.js'), 'utf8');
  for (const name of REMOVED_NAMES) {
    assert.ok(!new RegExp(`(function\\s+|const\\s+)${name}\\b`).test(source), `${name} must not be defined`);
  }
});

test('the remaining tree exports are untouched', () => {
  assert.strictEqual(typeof fingerprint.treeFingerprint, 'function');
  assert.strictEqual(typeof fingerprint.treeNodeFingerprints, 'function');
  assert.strictEqual(fingerprint.TREE_FINGERPRINT_ALGORITHM, 'tree-merkle-v1');
});

test('requireTreeMerkle accepts exactly tree-merkle-v1', () => {
  assert.strictEqual(fingerprint.requireTreeMerkle('tree-merkle-v1', 'algorithm'), 'tree-merkle-v1');
});

for (const bad of [undefined, 'legacy', null, '', 'tree-merkle-v2', 0, false]) {
  test(`requireTreeMerkle(${JSON.stringify(bad) ?? 'undefined'}) throws the version-boundary diagnostic naming the field`, () => {
    for (const field of ['algorithm', 'fingerprint_algorithm']) {
      assert.throws(
        () => fingerprint.requireTreeMerkle(bad, field),
        (error) => error instanceof Error && error.message === fingerprint.versionBoundaryMessage(field, bad),
      );
    }
  });
}

run('content-fingerprint-legacy-removal');
