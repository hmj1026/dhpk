'use strict';

const fs = require('node:fs');
const { test, run, assert } = require('./_lib/tinytest');
const {
  setup, updateAll, runCli, parseJson, installCodexSync,
} = require('./_lib/dhpk-install-update-fixtures');

const { stubCodex, queryCount } = require('./_lib/dhpk-install-probe-stub');

test('update --all dry-run runs each identical host query once per process', () => {
  const env = setup('probe-cache');
  installCodexSync(env);
  const log = stubCodex(env);

  for (let index = 0; index < 2; index += 1) {
    const result = runCli([
      'update', '--all', '--dry-run', '--project-root', env.project, '--json',
    ], env);
    assert.notStrictEqual(result.status, 64, result.stderr);
    parseJson(result, `probe cache ${index}`);
  }

  assert.strictEqual(queryCount(log, 'plugin list --json'), 2, fs.readFileSync(log, 'utf8'));
  assert.strictEqual(queryCount(log, 'plugin list --json', 'codex'), 0);
  assert.strictEqual(queryCount(log, 'debug prompt-input'), 2);
});

test('update --all reports one cached timeout with the existing diagnostic', () => {
  const env = setup('probe-timeout');
  installCodexSync(env);
  const log = stubCodex(env, { timeout: true });

  const report = updateAll(env);
  const diagnostic = report.status.surfaces['codex-native'].diagnostics
    .find((item) => item.code === 'CODEX_PROBE_TIMEOUT');

  assert.ok(diagnostic, JSON.stringify(report.status.surfaces['codex-native'].diagnostics));
  assert.ok(diagnostic.probe.durationMs >= 100, JSON.stringify(diagnostic.probe));
  assert.strictEqual(queryCount(log, 'plugin list --json'), 1, fs.readFileSync(log, 'utf8'));
});

run('dhpk-install-probe-cache');
