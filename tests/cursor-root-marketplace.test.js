'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const readMarketplace = (directory) => JSON.parse(fs.readFileSync(path.join(ROOT, directory, 'marketplace.json'), 'utf8'));

test('the root Cursor marketplace points to the Portable Core', () => {
  const marketplace = readMarketplace('.cursor-plugin');
  assert.strictEqual(marketplace.name, 'dhpk');
  assert.deepStrictEqual(marketplace.owner, readMarketplace('.claude-plugin').owner);
  assert.strictEqual(marketplace.plugins[0].name, 'dhpk');
  assert.strictEqual(marketplace.plugins[0].source, './dist/plugin');
});

run('cursor-root-marketplace');
