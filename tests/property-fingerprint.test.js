'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { check } = require('./_lib/property');
const { fingerprintPath } = require('../scripts/lib/content-fingerprint');

function tree(int, index) {
  return Array.from({ length: index === 0 ? 0 : 1 + int(8) }, (_, i) => ({
    name: 'dir/'.repeat(int(4)) + i,
    bytes: Array.from({ length: int(32) }, () => int(256)),
  }));
}

test('copy preserves the fingerprint and changing one byte breaks it', () => {
  check('tree', 40, tree, files => {
    const root = makeTempDir('dhpk-property-');
    const source = path.join(root, 'source');
    const copy = path.join(root, 'copy');
    fs.mkdirSync(source);
    for (const { name, bytes } of files) {
      const file = path.join(source, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(bytes));
    }
    fs.cpSync(source, copy, { recursive: true });
    const digest = fingerprintPath(source);
    assert.strictEqual(fingerprintPath(copy), digest);
    const target = files.find(file => file.bytes.length);
    if (target) {
      const [first, ...rest] = target.bytes;
      fs.writeFileSync(path.join(copy, target.name), Buffer.from([first ^ 1, ...rest]));
    } else {
      // Empty trees have no existing byte to flip.
      fs.appendFileSync(path.join(copy, files[0]?.name ?? 'empty'), Buffer.from([1]));
    }
    assert.notStrictEqual(fingerprintPath(copy), digest);
  }, files => files.map((_, i) => files.filter((file, j) => i !== j)));
});

run('property-fingerprint');
