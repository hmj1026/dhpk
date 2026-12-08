'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const DIRECTORY = path.join(ROOT, 'scripts', 'maintainer');
const MAINTAINER_SCRIPTS = fs.readdirSync(DIRECTORY)
  .filter((name) => name.endsWith('.js'))
  .sort();

function invoke(script, args) {
  return spawnSync(process.execPath, [path.join(DIRECTORY, script), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 15000,
  });
}

test('every maintainer JavaScript script prints non-empty help and exits successfully', () => {
  assert.ok(MAINTAINER_SCRIPTS.length > 0, 'expected maintainer JavaScript files');
  for (const script of MAINTAINER_SCRIPTS) {
    const result = invoke(script, ['--help']);
    assert.strictEqual(result.status, 0, `${script}: ${result.stderr}${result.stdout}`);
    assert.ok(result.stdout.trim().length > 0, `${script} printed empty help`);
  }
});

test('ci-watch and preflight modules print their verification-run usage when invoked directly', () => {
  for (const [script, subcommand] of [['ci-watch.js', 'ci-watch'], ['delivery-preflight.js', 'preflight']]) {
    const help = invoke(script, ['--help']);
    assert.strictEqual(help.status, 0, `${script}: ${help.stderr}${help.stdout}`);
    assert.match(help.stdout, new RegExp(`node scripts/maintainer/verification-run\\.js ${subcommand}`));

    const invalid = invoke(script, ['--unexpected']);
    assert.strictEqual(invalid.status, 2, `${script}: ${invalid.stderr}${invalid.stdout}`);
    assert.strictEqual(invalid.stderr, help.stdout, `${script} should print the same usage on stderr`);
    assert.strictEqual(invalid.stdout, '');
  }
});

run('maintainer-cli-help');
