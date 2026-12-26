'use strict';

// Conformance of the Package Receipt owner (#1241),
// scripts/lib/platform-provenance.js: each surface keeps its own
// inventory-digest ordering and its own receipt file shape.

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { builtPackage } = require('./_lib/on-demand-packages-fixture');
const receipts = require('../scripts/lib/platform-provenance');
const { inventoryDigestInsertionOrder, inventoryDigestKeySorted } = require('../scripts/lib/content-fingerprint');

const ROOT = path.join(__dirname, '..');
const PACKAGES = [
  { surface: 'cursor-plugin', root: 'plugins/dhpk-cursor', order: 'insertion' },
];

function packageDir(pkg) {
  return builtPackage(pkg.surface);
}

for (const pkg of PACKAGES) {
  test(`${pkg.surface}: the inventory digest uses the ${pkg.order} ordering`, () => {
    const inventory = { b: 1, a: { d: 2, c: 3 }, profiles: { ignored: true } };
    const expected = pkg.order === 'key-sorted' ? inventoryDigestKeySorted(inventory) : inventoryDigestInsertionOrder(inventory);
    assert.strictEqual(receipts.packageInventoryDigest(pkg.surface, inventory), expected);
    assert.notStrictEqual(inventoryDigestKeySorted(inventory), inventoryDigestInsertionOrder(inventory));
    const tracked = JSON.parse(fs.readFileSync(path.join(packageDir(pkg), 'provenance.json'), 'utf8'));
    const sourceInventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
    assert.strictEqual(receipts.packageInventoryDigest(pkg.surface, sourceInventory), tracked.inventoryDigest);
  });
}

test('agent-plugin: fingerprints.json takes the generator version the caller passes', () => {
  const text = receipts.serializePackageReceipt('agent-plugin', { provenance: { generatorVersion: '1.0.0' }, fingerprints: { a: '0'.repeat(64) }, generatorVersion: '9.9.9' });
  assert.strictEqual(JSON.parse(text.fingerprints).generatorVersion, '9.9.9');
  assert.deepStrictEqual(Object.keys(JSON.parse(text.fingerprints)), ['generatorVersion', 'surface', 'skills']);
});

run('package-receipt');
