'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, run } = require('./_lib/tinytest');
const { buildStacks } = require('../scripts/build/stacks');

const root = path.join(__dirname, '..');
const version = '1.0.0';
const reference = path.join(root, 'dist/claude-marketplace/stacks-package');

test('stacks retains the compiled skills and modules and declares its core dependency', () => {
  const files = buildStacks({ root, version });
  for (const directory of ['skills', 'modules']) {
    const names = [...new Set([...files.keys()]
      .filter((file) => file.startsWith(`${directory}/`))
      .map((file) => file.split('/')[1]))];
    const expected = fs.readdirSync(path.join(reference, directory), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    assert.deepEqual(names.sort(), expected.sort());
  }

  const manifestPath = '.claude-plugin/plugin.json';
  const manifest = JSON.parse(files.get(manifestPath).content);
  const existing = JSON.parse(fs.readFileSync(path.join(reference, manifestPath)));
  assert.deepEqual(manifest, { ...existing, version, dependencies: ['dhpk'] });
  assert.equal(files.has('.codex-plugin/plugin.json'), fs.existsSync(path.join(reference, '.codex-plugin/plugin.json')));
  assert.deepEqual([...files], [...buildStacks({ root, version })]);
});

run('build-stacks');
