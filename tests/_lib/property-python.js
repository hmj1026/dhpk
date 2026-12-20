'use strict';

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { ROOT } = require('./hookharness');

function python(source) {
  const result = spawnSync('python3', ['-B', '-c', source], {
    env: { ...process.env, PYTHONPATH: path.join(ROOT, 'scripts/hooks/_lib') }, encoding: 'utf8',
  });
  if (result.error) throw result.error;
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
}

module.exports = { python };
